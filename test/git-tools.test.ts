import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, vi, type TestContext } from "vitest"
import type { Assert, Context } from "../src/git.js"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { build } from "./fixture.ts"

const { gitTools }: typeof import("../src/git-tools.js") = await import(join(build, "git-tools.js"))
const ctx: Context = { agent: "worker", sessionID: "ses_a", messageID: "msg", id: "tool" }
const repo = "apps/main"

type DiffFile = Awaited<ReturnType<typeof import("../src/patch.js").diff>>["files"][number]

function write(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}

// Hash every fixture's index separately and the entire administrative tree,
// including linked worktree registrations. Also catch rewrites of equal bytes.
function checksums(root: string) {
  const admin = createHash("sha256"),
    index = createHash("sha256")
  function walk(dir: string, inside = false) {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name),
        s = lstatSync(path, { bigint: true })
      const track = inside || name === ".git"
      if (track) {
        admin.update(`${path} ${s.mode} ${s.ino} ${s.mtimeNs}`)
        if (s.isFile()) {
          const data = readFileSync(path)
          admin.update(data)
          if (name === "index") index.update(data)
        }
        if (s.isSymbolicLink()) admin.update(readlinkSync(path))
      }
      if (s.isDirectory()) walk(path, track)
    }
  }
  walk(root)
  return [index.digest("hex"), admin.digest("hex")]
}

function setup(t: TestContext, initial = true) {
  const base = join(tmpdir(), "opencode")
  mkdirSync(base, { recursive: true })
  const temp = mkdtempSync(join(base, "git-tools-"))
  t.onTestFinished(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, "workspace"),
    main = join(root, repo)
  mkdirSync(root)
  const run = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd, encoding: "utf8", stdio: "pipe", env: { HOME: temp, GIT_CONFIG_NOSYSTEM: "1", PATH: process.env.PATH } },
    ).trim()
  const git = (...args: string[]) => run(main, ...args)
  const init = (path: string) => run(root, "init", "-qb", "main", path)
  init(repo)
  const file = (path: string) => join(main, path)
  const put = (path: string, value: string | Buffer) => write(file(path), value)
  if (initial) {
    put("base", "original\n")
    put("stale", "unchanged\n")
    git("add", ".")
    git("commit", "-qm", "first")
    // An out-of-date stat cache makes plain porcelain diff rewrite the index.
    const time = new Date(Date.now() - 10000)
    utimesSync(file("stale"), time, time)
  }
  const requests: Parameters<Assert>[0][] = []
  function instance(
    deny?: (request: Parameters<Assert>[0]) => boolean,
    directory = root,
    project = directory,
    stopped?: AbortSignal,
  ) {
    const tools = gitTools(
      root,
      async request => {
        requests.push(request)
        if (deny?.(request))
          throw new ToolError({
            message: `Permission denied: ${request.action}`,
            error: {
              _tag: "Permission.BlockedError",
              permission: request.action,
              resources: request.resources,
              rules: [],
            },
          })
      },
      directory,
      project,
      stopped,
    )
    return async (name: string, input: Record<string, unknown> = {}, context = ctx) => {
      const before = checksums(temp)
      try {
        const tool = tools.find(tool => tool.name === `harness_${name}`)
        if (!tool) throw new Error(`Missing harness_${name}`)
        const result = await tool.execute(input, context)
        return JSON.parse(result.content)
      } finally {
        assert.deepEqual(checksums(temp), before, `Git metadata changed in harness_${name}`)
      }
    }
  }
  const call = instance()
  const diff = (input: Record<string, unknown> = {}) => call("diff", { repo, ...input })
  const capture = () => call("changes", { action: "capture", repos: [repo] })
  const compare = (id?: string) => call("changes", { action: "compare", id }, { ...ctx, sessionID: "ses_b" })
  return { root, temp, file, put, main, run, git, init, instance, requests, call, diff, capture, compare }
}

test("inventory refreshes selected live hints, never publishes manifest values or follows links", async t => {
  const { call, put, file, instance, root, temp } = setup(t)
  put("package.json", JSON.stringify({ scripts: { test: "private-command", "private-name": "ignored", build: 42 } }))
  put("src/index.ts", "private-source")
  put("AGENTS.md", "private-guidance")
  put("CLAUDE.md", "private-guidance")
  const query = { inventory: [repo, "missing"] }
  assert.equal((await call("repos")).inventory, undefined)
  const first = await call("repos", query)
  assert.deepEqual(first.inventory, [
    { repo, files: ["package.json", "AGENTS.md", "CLAUDE.md", "src/index.ts"], scripts: ["test"], skipped: [] },
    { repo: "missing", unknown: "not discovered" },
  ])
  assert.doesNotMatch(JSON.stringify(first), /private/)
  put("package.json", '{"scripts":{"check":"private"}}')
  for (const path of ["src/index.ts", "AGENTS.md", "CLAUDE.md"]) unlinkSync(file(path))
  assert.deepEqual((await call("repos", query)).inventory[0], {
    repo,
    files: ["package.json"],
    scripts: ["check"],
    skipped: [],
  })
  const denied = instance(r => r.action === "read" && r.resources[0] === `${repo}/package.json`)
  assert.deepEqual((await denied("repos", query)).inventory[0], { repo, files: [], skipped: ["package.json"] })
  const outside = instance(undefined, join(root, "other"))
  assert.deepEqual((await outside("repos", query)).inventory[0].files, [])
  for (const content of ["private-invalid", "x".repeat(131073)]) {
    put("package.json", content)
    assert.deepEqual((await call("repos", query)).inventory[0], { repo, files: [], skipped: ["package.json"] })
  }
  unlinkSync(file("package.json"))
  write(join(temp, "external"), '{"scripts":{"build":"hidden"}}')
  symlinkSync(join(temp, "external"), file("package.json"))
  symlinkSync(temp, file("app"))
  assert.deepEqual((await call("repos", query)).inventory[0], {
    repo,
    files: [],
    skipped: ["package.json", "app/_layout.tsx"],
  })
  await assert.rejects(call("repos", { inventory: ["../escape"] }))
})

test("bounded nested discovery, root checkout and registered linked worktrees only", async t => {
  const { root, temp, main, git, init, call, diff } = setup(t)
  const linked = ".agent/worktrees/apps/main--topic"
  git("worktree", "add", "-qb", "topic", join(root, linked))
  init(`${repo}/inner`)
  init(".")
  for (const path of ["dist", ".hidden", "node_modules", ".agent/plans", "a/b/c/d/e/f/g/h/i"]) init(`${path}/ignored`)
  const outside = join(temp, "outside")
  init(outside)
  symlinkSync(outside, join(root, "escape"))
  symlinkSync(main, join(root, "alias"))
  mkdirSync(join(root, "fake-marker"))
  symlinkSync(join(main, ".git"), join(root, "fake-marker/.git"))
  write(join(root, "forged/.git"), readFileSync(join(root, linked, ".git")))
  write(join(root, "foreign/.git"), `gitdir: ${outside}/.git/worktrees/x\n`)
  write(join(root, "module/.git"), `gitdir: ${main}/.git/modules/x\n`)
  const result = await call("repos")
  assert.deepEqual(result.repos.sort(), [".", repo, `${repo}/inner`, linked].sort())
  assert.equal(result.truncated, "depth")
  assert.equal((await call("status")).truncated, "depth")
  for (const path of ["forged", "foreign", "module", "fake-marker"])
    assert.ok(result.skipped.some((e: { repo: string }) => e.repo === path))
  const selected = await call("status", { repos: [linked, "escape", "alias", "forged", "foreign", "module", "."] })
  assert.equal(selected.skipped.length, 5)
  assert.equal(selected.repos[0].branch, "topic")
  assert.equal(selected.repos[1].unborn, true)
  assert.ok((await diff()).files.some((f: DiffFile) => f.path === "inner" && f.skipped === "nested repository"))
  write(join(main, ".git/worktrees/main--topic/gitdir"), `${join(root, "other/.git")}\n`)
  assert.ok((await diff({ repo: linked })).skipped)
})

test("strict schemas, permissions, traversal, symlinked components and unlinked files", async t => {
  const { temp, root, file, put, call, instance, requests, diff, capture } = setup(t)
  for (const path of ["", "..", "a/../x", "./x", "/tmp", ".git", "a/.git/x", "-n", "x/--", ":/x", "x\\x", "a\0b"]) {
    await assert.rejects(diff({ repo: path }))
    await assert.rejects(diff({ paths: [path] }))
  }
  for (const input of [
    { paths: [] },
    { paths: ["a", "a"] },
    { mode: "raw" },
    { paths: true },
    { patch: "yes" },
    { cursor: "x" },
  ])
    await assert.rejects(diff(input))
  await assert.rejects(call("repos", { depth: 1 }))
  await assert.rejects(call("status", { paths: 1 }))
  await assert.rejects(call("changes", { action: "capture", id: "bad" }))
  await assert.rejects(call("changes", { action: "compare", repos: [repo] }))
  assert.equal(requests.length, 0)
  const deny = instance(() => true)
  for (const [name, input] of [
    ["repos", {}],
    ["status", {}],
    ["diff", { repo }],
    ["changes", { action: "capture" }],
  ] as const)
    await assert.rejects(deny(name, input), /denied/)
  assert.deepEqual(
    requests.map(r => r.resources[0]),
    [root, root, `combined ${join(root, repo)}`, `capture ${root}`],
  )
  for (const r of requests) {
    assert.deepEqual(r.save, [])
    assert.deepEqual(r.source, { type: "tool", id: ctx.id, messageID: ctx.messageID })
  }
  const outside = join(temp, "outside/private")
  write(outside, "never-return")
  symlinkSync(outside, file("filelink"))
  symlinkSync(dirname(outside), file("dirlink"))
  linkSync(outside, file("hardlink"))
  put("-flag", "never-return")
  put("local", "safe")
  const result = await diff({ patch: true })
  assert.ok(!result.patch.includes("never-return") && result.patch.includes("+safe"))
  assert.equal(result.files.filter((f: DiffFile) => f.skipped).length, 4)
  assert.equal((await capture()).repos[0].unknown.length, 4)
  assert.ok((await diff({ paths: ["dirlink/private"], patch: true })).skipped)
  assert.ok(requests.some(r => r.action === "read" && r.resources[0] === `${repo}/local`))
  const denied = await instance(r => r.action === "read")("diff", { repo, paths: ["local"], patch: true })
  assert.ok(!denied.patch && denied.files[0].skipped === "read permission denied")
  await instance(undefined, join(root, repo))("diff", { repo, paths: ["local"], patch: true })
  assert.deepEqual(requests.at(-1)?.resources, ["local"])
})

test("read rule denials skip a file, but user rejections stop further requests", async t => {
  const { put, instance } = setup(t)
  put("base", "changed")
  put("another", "new")
  const input = { repo, patch: true }
  const denied = await instance(r => {
    if (r.action !== "read") return false
    const resource = r.resources[0]
    if (resource === undefined) throw new Error("Missing read permission resource")
    return resource.endsWith("/base")
  })("diff", input)
  assert.ok(denied.patch.includes("+new") && !denied.patch.includes("+changed"))
  assert.equal(denied.files.find((f: DiffFile) => f.path === "base").skipped, "read permission denied")
  for (const error of [
    Object.assign(new Error(), { _tag: "Permission.DeclinedError" }),
    new ToolError({ message: "stop", error: { _tag: "Permission.CorrectedError", feedback: "stop" } }),
  ]) {
    let reads = 0
    const call = instance(r => {
      if (r.action === "read") {
        reads++
        throw error
      }
      return false
    })
    await assert.rejects(call("diff", input), e => e === error)
    assert.equal(reads, 1)
  }
})

test("status includes clean, detached, unborn, staged, unstaged, deleted, conflicts and operations", async t => {
  const { call, init, git, put, file, run, root } = setup(t)
  init("unborn")
  write(join(root, "unborn/new"), "hi\n")
  run(join(root, "unborn"), "add", "new")
  const all = await call("status")
  assert.equal(all.truncated, false)
  assert.equal(all.repos.length, 2)
  const unborn = all.repos.find((r: { repo: string }) => r.repo === "unborn"),
    clean = all.repos.find((r: { repo: string }) => r.repo === repo)
  assert.ok(unborn.unborn && !unborn.head && unborn.staged === 1)
  assert.ok(!clean.unborn && clean.head && !clean.unstaged && !clean.paths)
  assert.ok((await call("diff", { repo: "unborn", mode: "staged", patch: true })).patch.includes("+hi"))
  git("checkout", "-q", "--detach")
  put("base", "edited")
  unlinkSync(file("stale"))
  put("add", "a")
  git("add", "add")
  put("extra", "b")
  const dirty = (await call("status", { repos: [repo], paths: true })).repos[0]
  assert.equal(dirty.branch, null)
  assert.deepEqual([dirty.staged, dirty.unstaged, dirty.deleted, dirty.untracked, dirty.paths.length], [1, 2, 1, 1, 4])
  git("commit", "-qam", "other")
  const other = git("rev-parse", "HEAD")
  git("checkout", "-q", "main")
  put("base", "conflict")
  git("commit", "-qam", "main")
  assert.throws(() => git("merge", other))
  const merged = (await call("status", { repos: [repo] })).repos[0]
  assert.equal(merged.conflicted, 1)
  assert.equal(merged.operation, "MERGE_HEAD")
})

test("diff modes, rename permissions, delete, mode change, binary, oversized and gitlinks", async t => {
  const { file, put, git, diff, call, requests, instance } = setup(t)
  put("edit", "first\n")
  put("mode", "run\n")
  git("add", ".")
  git("commit", "-qm", "more")
  git("mv", "base", "renamed")
  git("rm", "-q", "stale")
  chmodSync(file("mode"), 0o755)
  put("edit", "second\n")
  git("add", "edit")
  put("edit", "third\n")
  put("binary", Buffer.from([0, 255]))
  put("oversized", "x".repeat(131073))
  put("loose", "loose\n")
  git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},module`)
  const summary = await diff()
  assert.equal(summary.patch, undefined)
  assert.ok(!requests.some(r => r.action === "read"))
  const by = (name: string) => summary.files.find((f: DiffFile) => f.path === name)
  assert.equal(by("renamed").from, "base")
  assert.equal(by("stale").status, "D")
  assert.equal(by("mode").newMode, "100755")
  assert.equal(by("binary").skipped, "binary")
  assert.ok(by("oversized").skipped.includes("oversized"))
  assert.equal(by("module").skipped, "gitlink")
  assert.equal(by("module").status, "A")
  for (const [mode, old, now] of [
    ["combined", "first", "third"],
    ["unstaged", "second", "third"],
    ["staged", "first", "second"],
  ]) {
    const result = await diff({ mode, patch: true, paths: ["edit"] })
    assert.ok(result.patch.includes(`-${old}\n+${now}`))
    assert.equal(result.files.length, 1)
  }
  const result = await diff({ patch: true })
  assert.ok(
    result.patch.includes("+loose") && result.patch.includes("-unchanged") && result.patch.includes("rename from base"),
  )
  assert.ok(requests.every(r => r.resources[0]?.endsWith("/module") === false))
  for (const name of ["base", "renamed"]) {
    const denied = await instance(r => r.action === "read" && r.resources[0] === `${repo}/${name}`)("diff", {
      repo,
      patch: true,
      paths: ["renamed", "edit"],
    })
    assert.ok(denied.patch.includes("+third") && !denied.patch.includes("rename from"))
    assert.equal(denied.files.find((f: DiffFile) => f.path === "renamed").skipped, "read permission denied")
  }
  assert.equal((await call("status")).repos[0].submodules, "ignored")
})

test("pages are byte bounded, lossless UTF-8 and never mixed across changes or paths", async t => {
  const { put, diff } = setup(t)
  const line = "가".repeat(7500)
  put("paged", line + "\n")
  const first = await diff({ patch: true })
  let body = first.patch,
    cursor = first.next
  assert.ok(first.truncated && cursor && Buffer.byteLength(body) <= 8192)
  while (cursor) {
    const page = await diff({ patch: true, cursor })
    assert.ok(Buffer.byteLength(page.patch) <= 8192)
    body += page.patch
    cursor = page.next
  }
  assert.ok(body.includes(line))
  await assert.rejects(diff({ patch: true, paths: ["paged"], cursor: first.next }), /Diff changed/)
  const selected = { patch: true, paths: ["paged"] }
  const scoped = await diff(selected)
  put("base", "unrelated change")
  assert.ok((await diff({ ...selected, cursor: scoped.next })).patch)
  put("paged", line + "more")
  await assert.rejects(diff({ ...selected, cursor: scoped.next }), /Diff changed/)
  await assert.rejects(diff({ patch: true, cursor: first.next }), /Diff changed/)
})

test("Git counts and applicable separated hunks, literal names, no redaction outside the shown context", async t => {
  const { temp, put, git, diff } = setup(t)
  const path = "src/[a].ts",
    copy = join(temp, "copy")
  const lines = Array.from({ length: 200 }, (_, n) => `line ${n}\n`)
  lines[100] = `const password = "fixture-value"\n`
  put(path, lines.join(""))
  write(join(copy, path), lines.join(""))
  put("src/a.ts", "other\n")
  git("add", ".")
  git("commit", "-qm", "long")
  lines[1] = "first\n"
  lines[198] = "last\n"
  put(path, lines.join(""))
  put("src/a.ts", "unselected\n")
  const selected = { paths: [path] }
  const summary = await diff(selected)
  assert.deepEqual(
    summary.files.map((f: DiffFile) => [f.path, f.added, f.removed]),
    [[path, 2, 2]],
  )
  const result = await diff({ ...selected, patch: true })
  assert.equal(result.patch.match(/^@@ /gm)?.length, 2)
  assert.ok(!result.patch.includes("fixture-value") && !result.patch.includes("unselected"))
  execFileSync("git", ["apply", "--check"], { input: result.patch, cwd: copy, stdio: "pipe" })
  git("--literal-pathspecs", "add", "--", path)
  assert.equal((await diff({ ...selected, mode: "staged" })).files[0].added, 2)
  put(path, lines.join("") + "another\n")
  assert.equal((await diff({ ...selected, mode: "unstaged" })).files[0].added, 1)
})

test("unborn SHA-256 uses the repository's unwritten empty tree; large tracked sides are bounded", async t => {
  const { root, run, call } = setup(t)
  const dir = join(root, "sha256")
  run(root, "init", "-qb", "main", "--object-format=sha256", dir)
  write(join(dir, "small"), "one\ntwo\n")
  write(join(dir, "large"), Buffer.alloc(131073))
  run(dir, "add", ".")
  for (const mode of ["staged", "combined"]) {
    const result = await call("diff", { repo: "sha256", mode, patch: true })
    assert.ok(result.patch.includes("+two"))
    assert.equal(result.files.find((f: DiffFile) => f.path === "small").added, 2)
    assert.ok(result.files.find((f: DiffFile) => f.path === "large").skipped.includes("oversized"))
  }
})

test("ordinary source, expressions and hashes pass; literal credentials and secret stores do not", async t => {
  const { put, git, diff } = setup(t)
  put(".env", "before\n")
  git("add", ".env")
  git("commit", "-qm", "existing env")
  put(".env", "after\n")
  put("base", "ordinary\n")
  const safe: [string, string][] = [
    ["src/token.service.ts", "const token = await getToken()"],
    ["src/token/issuer.ts", "const token = sign(payload)"],
    ["src/secret-store.ts", "secret: sessionSecret,"],
    ["src/password.dto.ts", "password: this.config.get('PASSWORD')"],
    ["types.ts", "accessToken: string;"],
    ["lookup.ts", "const secret = process.env.JWT_SECRET"],
    ["use.ts", "const apiKey = loadKey()"],
    ["assert.ts", "if (token === 'expected') return true"],
    ["commit", "a123456789".repeat(4)],
    ["digest", "ab123456".repeat(8)],
    [".env.example", `PASSWORD=\${PASSWORD}`],
  ]
  const literals: [string, string][] = [
    ["values.ts", "const apiKey = 'fixture-only'"],
    ["quoted.json", '{"client_secret": "fixture-only"}'],
    ["plain.ini", "PASSWORD=fixture-only"],
    ["plain.yaml", "access_token: fixture-only"],
    ["auth.ts", 'const password: string = "fixture-only"'],
    ["notes", "https://user:fixture-only@host.invalid"],
    ["provider", "ghp_" + "A".repeat(36)],
    ["jwt", "eyJheader.payload.signature"],
    ["pem-header", "-----BEGIN PRIVATE KEY-----"],
    ["pem-body", "MTIzNDU2".repeat(8)],
  ]
  const stores = [
    ".env.local",
    "tls.crt",
    "id_rsa",
    ".npmrc",
    ".aws/config",
    "secret.yaml",
    "client_credentials.json",
    "credentials",
    "access-token.txt",
    "session-secret.toml",
    "secret.ini",
  ]
  for (const [path, data] of [...safe, ...literals]) put(path, data + "\n")
  for (const path of stores) put(path, "fixture-only")
  const result = await diff({ patch: true })
  const file = (path: string) => result.files.find((f: DiffFile) => f.path === path)
  assert.ok(result.patch.includes("+ordinary") && !result.patch.includes("fixture-only"))
  for (const [path] of safe) assert.ok(!file(path).skipped && result.patch.includes(`b/${path}`), path)
  for (const [path] of literals) assert.equal(file(path).skipped, "sensitive content", path)
  for (const path of [".env", ...stores]) assert.equal(file(path).skipped, "sensitive path", path)
})

test("credential checks bound repeated near-matches on 128 KiB lines", async t => {
  const { put, diff } = setup(t)
  for (const pattern of ["eyJ", "eyJ-", "token=$", "://user:pass", "bearer "]) {
    put("large.ts", pattern.repeat(131072).slice(0, 131072))
    const start = performance.now()
    const result = await diff({ patch: true })
    const ms = performance.now() - start
    console.info(`128 KiB ${pattern}: ${ms.toFixed(1)} ms including Git and metadata checks`)
    assert.ok(result.next && ms < 2000)
  }
})

test("withholds sensitive old and new paths, unpaired moves and embedded credentials across modes", async t => {
  const { file, put, git, diff, requests } = setup(t)
  const canary = "private-canary"
  for (const path of [".env.old", "input", "private.pem", ".env.move", "ordinary"]) put(path, `${canary}-${path}\n`)
  put("ordinary", `password=${canary}\n`)
  git("add", ".")
  git("commit", "-qm", "base")
  git("mv", ".env.old", "harmless")
  git("mv", "input", ".env.new")
  git("rm", "-q", "private.pem")
  renameSync(file(".env.move"), file("loose"))
  put("loose", `${canary} altered\n`)
  put(".env.local", canary)
  put("ordinary", "now harmless")
  for (const mode of ["staged", "unstaged", "combined"]) {
    const result = await diff({ patch: true, mode })
    assert.ok(!result.patch.includes(canary))
  }
  const moved = await diff({ patch: true, paths: ["loose"] })
  assert.ok(!moved.patch && moved.files[0].skipped.includes("move"))
  git("add", "-A")
  const unpaired = await diff({ patch: true, paths: ["loose"], mode: "staged" })
  assert.ok(!unpaired.patch && unpaired.files[0].skipped)
  assert.ok(requests.filter(r => r.action === "read").every(r => r.resources[0] === `${repo}/ordinary`))
  put("loose", `${canary} changed after staging\n`)
  put("base", "independent edit")
  for (const mode of ["combined", "unstaged", "staged"]) {
    const guarded = await diff({ patch: true, mode, paths: ["loose", "base"] })
    assert.ok(guarded.files.find((f: DiffFile) => f.path === "loose").skipped.includes("move"))
    assert.ok(!guarded.patch.includes(canary))
    if (mode !== "staged") assert.ok(guarded.patch.includes("+independent edit"))
  }
  git("commit", "-qam", "moves")
  put("regular", `api_key=${canary}`)
  put("ordinary", `password: ${canary}\n`)
  git("add", "ordinary")
  put("ordinary", "clean again")
  for (const mode of ["staged", "unstaged", "combined"]) {
    const result = await diff({ mode, patch: true })
    assert.ok(!result.patch.includes(canary))
    assert.ok(result.files.some((f: DiffFile) => f.skipped === "sensitive content"))
  }
})

test("an unpaired move into a secret store withholds the deleted source, not unrelated additions", async t => {
  const { file, put, git, diff } = setup(t)
  renameSync(file("base"), file(".env"))
  put(".env", "changed copy")
  put("independent", "visible")
  const first = await diff({ patch: true })
  assert.ok(first.files.find((f: DiffFile) => f.path === "base").skipped.includes("move"))
  assert.ok(first.patch.includes("+visible") && !first.patch.includes("-original"))
  git("add", "-A")
  const staged = await diff({ patch: true, mode: "staged", paths: ["base"] })
  assert.ok(!staged.patch && staged.files[0].skipped.includes("move"))
})

test("no repo commands, filter processes, hooks, external diff, textconv, fsmonitor or lazy fetch", async t => {
  const { git, file, put, temp, diff, call, capture } = setup(t)
  const marker = join(temp, "marker"),
    script = join(temp, "unsafe")
  write(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
  chmodSync(script, 0o700)
  for (const key of ["core.fsmonitor", "diff.external", "diff.unsafe.command", "diff.unsafe.textconv", "core.pager"])
    git("config", key, script)
  for (const hook of ["post-index-change", "fsmonitor-watchman", "pre-commit"]) {
    put(`.git/hooks/${hook}`, readFileSync(script))
    chmodSync(file(`.git/hooks/${hook}`), 0o700)
  }
  put(".gitattributes", "base diff=unsafe filter=unsafe\n")
  put("base", "working")
  const all = async () => {
    await call("repos")
    await call("status")
    await capture()
    const result = await diff({ patch: true })
    assert.equal(existsSync(marker), false)
    return result
  }
  assert.ok((await all()).patch.includes("+working"))
  for (const key of ["filter.unsafe.clean", "filter.unsafe.process", "hook.bad.command", "remote.origin.promisor"]) {
    git("config", key, key.includes("promisor") ? "true" : script)
    assert.ok((await all()).skipped)
    git("config", "--unset", key)
  }
})

test("hidden and split indexes are never treated as clean or refreshed", async t => {
  const { call, diff, capture, git } = setup(t)
  git("update-index", "--assume-unchanged", "base")
  assert.equal((await diff()).skipped, "hidden index entries")
  git("update-index", "--no-assume-unchanged", "base")
  git("update-index", "--split-index")
  await call("repos")
  assert.equal((await call("status")).skipped[0].reason, "split index")
  assert.equal((await diff()).skipped, "split index")
  assert.equal((await capture()).skipped[0].reason, "split index")
})

test("cross-session baselines detect pre-existing edits, deletions, staging, reverts and commits without contents", async t => {
  const { put, file, git, capture, compare, instance, root } = setup(t)
  put("base", "dirty")
  put("stale", "to revert")
  put("untracked", "old")
  put("to-delete", "old")
  put("to-stage", "stage me")
  put("large", Buffer.alloc(1024 * 1024 + 1))
  const baseline = await capture()
  assert.ok(/^[a-f0-9]{48}$/.test(baseline.id))
  assert.equal(baseline.repos[0].captured, 5)
  assert.equal(baseline.repos[0].unknown[0].path, "large")
  assert.ok(!JSON.stringify(baseline).includes("stage me"))
  assert.equal((await compare(baseline.id)).repos[0].changes.length, 0)
  put("base", "newer")
  put("stale", "unchanged\n")
  put("untracked", "new")
  unlinkSync(file("to-delete"))
  git("add", "to-stage")
  const changed = await compare(baseline.id)
  assert.deepEqual(changed.repos[0].changes.map((c: { path: string }) => c.path).sort(), [
    "base",
    "stale",
    "to-delete",
    "to-stage",
    "untracked",
  ])
  assert.equal(changed.repos[0].changes.find((c: { path: string }) => c.path === "stale").change, "reverted")
  assert.equal(changed.repos[0].changes.find((c: { path: string }) => c.path === "to-delete").change, "deleted")
  assert.ok(!changed.repos[0].headMoved && changed.note.includes("anyone"))
  git("commit", "-qm", "commit")
  assert.ok((await compare(baseline.id)).repos[0].headMoved)
  assert.ok((await instance()("changes", { action: "compare", id: baseline.id })).unknown)
  const controller = new AbortController()
  const old = instance(undefined, root, root, controller.signal)
  const { id } = await old("changes", { action: "capture" })
  controller.abort()
  assert.ok((await old("changes", { action: "compare", id })).unknown)
  assert.ok((await compare("unknown")).unknown)
  assert.ok((await compare()).unknown)
  vi.spyOn(Date, "now").mockImplementation(() => baseline.expires + 1)
  assert.ok((await compare(baseline.id)).unknown)
})

test("changes lists both paths of a staged rename while status and diff preserve pairing", async t => {
  const { git, put, file, call, capture, compare, diff } = setup(t)
  put("other/a", "moving")
  git("add", "other/a")
  git("commit", "-qm", "before move")
  const before = await capture()
  mkdirSync(file("scope"))
  git("mv", "other/a", "scope/b")
  const result = await compare(before.id)
  assert.ok(result.note.includes("only repos captured"))
  assert.deepEqual(result.repos[0].changes, [
    { path: "other/a", change: "deleted" },
    { path: "scope/b", change: "new change" },
  ])
  assert.equal((await call("status", { paths: true })).repos[0].paths[0].from, "other/a")
  assert.equal((await diff()).files[0].from, "other/a")
})

test("a gitlink-only commit is visible even when submodule worktrees are ignored", async t => {
  const { git, capture, compare } = setup(t)
  const update = () => {
    git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},module`)
    git("commit", "-qm", "update gitlink")
  }
  git("config", "diff.ignoreSubmodules", "all")
  update()
  const before = await capture()
  update()
  const result = (await compare(before.id)).repos[0]
  assert.equal(result.headMoved, true)
  assert.deepEqual(result.changes, [{ path: "module", change: "committed", committed: true }])
})

test("clean-to-committed changes, deletes, missing old commits and unborn baselines", async t => {
  const { capture, compare, file, put, git } = setup(t, false)
  const initial = await capture()
  put("tracked", "first")
  put("removed", "gone")
  git("add", ".")
  git("commit", "-qm", "first")
  assert.equal((await compare(initial.id)).repos[0].changes.length, 2)
  const before = await capture(),
    old = git("rev-parse", "HEAD")
  put("tracked", "second")
  git("rm", "-q", "removed")
  put("added", "third")
  git("add", ".")
  git("commit", "-qm", "second")
  const result = (await compare(before.id)).repos[0]
  assert.ok(result.headMoved)
  assert.deepEqual(result.changes, [
    { path: "added", change: "committed", committed: true },
    { path: "removed", change: "deleted", committed: true },
    { path: "tracked", change: "committed", committed: true },
  ])
  unlinkSync(file(`.git/objects/${old.slice(0, 2)}/${old.slice(2)}`))
  assert.ok((await compare(before.id)).repos[0].unknown[0].reason.includes("commit comparison unavailable"))
})

test("caps path lists, snapshots and file count; timeout does not claim a clean checkout", async t => {
  const { put, call, diff, capture, compare, init } = setup(t)
  const first = await capture()
  for (let i = 0; i < 16; i++) await capture()
  assert.ok((await compare(first.id)).unknown)
  for (let i = 0; i < 1025; i++) put(`many/${i}`, "x")
  const counts = (await call("status", { paths: true })).repos[0]
  assert.ok(counts.truncated && counts.paths.length === 64 && counts.untracked === 1025)
  assert.ok((await diff()).truncated)
  assert.ok((await capture()).repos[0].truncated)
  init("second")
  let now = Date.now()
  vi.spyOn(Date, "now").mockImplementation(() => (now += 13000))
  const timeout = await call("status", { repos: [repo, "second"] })
  assert.ok(!timeout.repos.length && timeout.skipped.every((r: { reason: string }) => r.reason === "timeout"))
  assert.equal((await call("repos")).truncated, "time")
})

test("discovery has a repository ceiling and an individual Git timeout", async t => {
  const { init, call, temp } = setup(t)
  for (let i = 0; i < 32; i++) init(`more-${i}`)
  const found = await call("repos")
  assert.ok(found.truncated === "repos" && found.repos.length === 32)
  const path = process.env.PATH
  t.onTestFinished(() => {
    process.env.PATH = path
  })
  const shim = join(temp, "bin/git")
  write(shim, "#!/bin/sh\nexec /bin/sleep 15\n")
  chmodSync(shim, 0o700)
  process.env.PATH = dirname(shim)
  const result = await call("status", { repos: [repo] })
  assert.equal(result.skipped[0].reason, "git timeout")
})
