import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "vitest"
import type { Assert, Context } from "../src/git.js"
import { pathToFileURL } from "node:url"
import { build } from "./fixture.ts"

const moduleURL = pathToFileURL(join(build, "checkpoint.js"))
const { checkpointTool }: typeof import("../src/checkpoint.js") = await import(join(build, "checkpoint.js"))
const { worktreeTool }: typeof import("../src/worktree.js") = await import(join(build, "worktree.js"))
const ctx: Context = { sessionID: "ses_test", agent: "orchestrator", id: "tool", messageID: "msg" }
const plan = "keep.md",
  original = "\ufeff# 계획\r\n\r\nPreserve me without a final newline"
const save = { action: "save", plan, task: "fix regression", next: "review fix", rev: 0 }
const check = { action: "check", plan }
const artifact = ".review/test/result.md"

function setup(t: TestContext) {
  const base = join(tmpdir(), "opencode")
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, "h578-2-cp-"))
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, ".agent/plans"),
    file = join(dir, plan)
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(root, ".review/test"), { recursive: true })
  writeFileSync(file, original)
  writeFileSync(join(root, artifact), "shared evidence")
  const repo = join(root, "app")
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: repo, env, encoding: "utf8" },
    ).trim()
  mkdirSync(repo)
  git("init", "-q", "-b", "main")
  writeFileSync(join(repo, "tracked"), "seed")
  git("add", ".")
  git("commit", "-qm", "base")
  const requests: Parameters<Assert>[0][] = []
  const call = async (
    input: Record<string, unknown>,
    permit: Assert = async request => {
      requests.push(request)
    },
  ) => JSON.parse((await checkpointTool(root, permit).execute(input, ctx)).content)
  const contents = () => readFileSync(file, "utf8")
  return { root, repo, dir, file, git, call, requests, contents }
}

test("single durable block: reopen in a fresh process, compare three groups, preserve surrounding plan text", async t => {
  const { root, dir, file, call, git, requests, contents } = setup(t)
  const other = join(dir, "other.md")
  writeFileSync(other, "untouched")
  const wt = worktreeTool(root, async () => {})
  const tree = JSON.parse((await wt.execute({ action: "create", repo: "app", id: "one" }, ctx)).content)
  const effects = ["planned", "started", "done", "unknown"].map(status => ({ step: `effect ${status}`, status }))
  const first = await call({ ...save, effects, repos: [tree.path], artifacts: [artifact] })
  assert.equal(first.rev, 1)
  assert.equal(first.status, "open")
  assert.deepEqual(requests[0], {
    action: "harness_checkpoint",
    resources: [`save ${file}`],
    save: [],
    agent: ctx.agent,
    sessionID: ctx.sessionID,
    source: { type: "tool", id: ctx.id, messageID: ctx.messageID },
  })
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(contents().startsWith(original), true)
  assert.doesNotMatch(contents(), /shared evidence|seed/)
  assert.deepEqual(await call({ action: "list" }), { open: [{ ...first, task: save.task }], damaged: [], closed: 0 })
  assert.equal(readFileSync(other, "utf8"), "untouched")
  const script = `import {checkpointTool} from "${moduleURL.href}"
    const tool = checkpointTool(process.cwd(), async () => {})
    console.log((await tool.execute(${JSON.stringify(check)}, ${JSON.stringify(ctx)})).content)`
  const current = JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8" }),
  )
  assert.equal(current.shared.planChanged, false)
  assert.equal(current.shared.artifacts[0].changed, false)
  assert.match(current.shared.note, /not isolated/)
  assert.equal(current.repos[0].saved.path, "app")
  assert.equal(current.repos[0].headChanged, false)
  assert.equal(current.worktrees[0].saved.main, "app")
  assert.equal(current.worktrees[0].saved.base, tree.base)
  assert.equal(current.worktrees[0].identityChanged, false)
  assert.deepEqual(
    current.unfinished,
    effects.filter(e => e.status !== "done"),
  )
  assert.match(current.instruction, /verify the outcome, do not rerun/)
  appendFileSync(file, "appended text\n")
  writeFileSync(join(root, artifact), "new evidence")
  git("switch", "-qc", "new-branch")
  git("commit", "--allow-empty", "-qm", "move")
  writeFileSync(join(root, tree.path, "untracked"), "private file contents")
  const before = contents()
  const changed = await call(check)
  assert.equal(changed.shared.planChanged, true)
  assert.equal(changed.shared.artifacts[0].changed, true)
  assert.equal(changed.repos[0].headChanged, true)
  assert.equal(changed.repos[0].branchChanged, true)
  assert.equal(changed.repos[0].changesChanged, false)
  assert.equal(changed.worktrees[0].changesChanged, true)
  assert.deepEqual(changed.worktrees[0].paths, ["untracked"])
  assert.equal(contents(), before)
  await assert.rejects(call(save), /Stale/)
  const second = await call({ ...save, rev: 1, next: "write $& tests" })
  assert.equal(second.rev, 2)
  assert.equal(contents().split("<!-- harness-checkpoint").length, 2)
  assert.equal(contents().startsWith(original), true)
  assert.equal(contents().endsWith("appended text\n"), true)
  assert.doesNotMatch(contents(), /private file contents|untracked/)
  assert.equal((await call(check)).shared.planChanged, false)
  await assert.rejects(call({ plan, action: "close", status: "completed", rev: 1 }), /Stale/)
  assert.equal((await call({ plan, action: "close", status: "abandoned", rev: 2 })).status, "abandoned")
  assert.equal((await call(check)).rev, 3)
  await assert.rejects(call({ ...save, rev: 3 }), /Closed/)
})

test("digest includes staged, unstaged and untracked content even with identical changed paths", async t => {
  const { repo, call, git, contents } = setup(t)
  const tracked = join(repo, "tracked"),
    added = join(repo, "a \n name")
  writeFileSync(tracked, "staged")
  git("add", "tracked")
  writeFileSync(tracked, "unstaged")
  writeFileSync(added, "secret bytes")
  await call({ ...save, repos: ["app"] })
  const initial = (await call(check)).repos[0]
  assert.equal(initial.current.changes, 2)
  assert.equal(initial.changesChanged, false)
  assert.deepEqual(initial.paths, ["tracked", "a \n name"])
  for (const [file, before] of [
    [tracked, "unstaged"],
    [added, "secret bytes"],
  ] as const) {
    writeFileSync(file, before.toUpperCase())
    assert.equal((await call(check)).repos[0].changesChanged, true)
    writeFileSync(file, before)
  }
  writeFileSync(tracked, "new index only")
  git("add", "tracked")
  writeFileSync(tracked, "unstaged")
  assert.equal((await call(check)).repos[0].changesChanged, true)
  assert.doesNotMatch(contents(), /secret bytes|staged|tracked|new index/)
  assert.equal((await call({ action: "close", plan, rev: 1, status: "completed" })).status, "completed")
})

test("missing main, missing or replaced worktree identity and missing artifact are distinct", async t => {
  const { root, repo, git, call } = setup(t)
  const wt = worktreeTool(root, async () => {})
  const { path } = JSON.parse((await wt.execute({ action: "create", repo: "app", id: "one" }, ctx)).content)
  await call({ ...save, repos: [path], artifacts: [artifact] })
  git("-C", join(root, path), "switch", "-qc", "unexpected")
  const changed = (await call(check)).worktrees[0]
  assert.equal(changed.branchChanged, true)
  assert.equal(changed.identityChanged, true)
  assert.equal(changed.current.branch, "unexpected")
  await assert.rejects(call({ ...save, rev: 1 }), /branch mismatch/)
  git("-C", join(root, path), "switch", "-q", "harness/one")
  git("worktree", "unlock", join(root, path))
  git("worktree", "lock", "--reason", `harness:v1:app:one:${"a".repeat(40)}`, join(root, path))
  assert.equal((await call(check)).worktrees[0].identityChanged, true)
  renameSync(join(root, path), join(root, path + "-moved"))
  rmSync(join(root, artifact))
  const missing = await call(check)
  assert.match(missing.worktrees[0].error, /Missing/)
  assert.match(missing.shared.artifacts[0].error, /Missing/)
  assert.equal(missing.repos[0].headChanged, false)
  renameSync(repo, repo + "-missing")
  assert.match((await call(check)).repos[0].error, /Missing/)
})

test("concurrent writers, leftover lock, permission rejection and failed capture preserve recoverability", async t => {
  const { call, file, contents } = setup(t)
  const denied = new Error("rejected")
  await assert.rejects(
    call(save, async () => {
      throw denied
    }),
    error => error === denied,
  )
  assert.equal(contents(), original)
  assert.equal(existsSync(file + ".lock"), false)
  writeFileSync(file + ".lock", "previous writer")
  await assert.rejects(call(save), /Verify no writer.*manual removal/)
  assert.equal(readFileSync(file + ".lock", "utf8"), "previous writer")
  rmSync(file + ".lock")
  await assert.rejects(call({ ...save, repos: ["missing"] }), /Missing/)
  assert.equal(contents(), original)
  assert.equal(existsSync(file + ".lock"), false)
  const concurrent = await Promise.allSettled([call({ ...save, repos: ["app"] }), call(save)])
  assert.equal(concurrent.filter(r => r.status === "fulfilled").length, 1)
  assert.match(concurrent.find(r => r.status === "rejected")?.reason.message, /Locked|Stale/)
  assert.equal((await call(check)).rev, 1)
  assert.equal(existsSync(file + ".lock"), false)
})

test("concurrent external edits during capture are not overwritten", async t => {
  const { root, call, file, contents } = setup(t)
  const originalPath = process.env.PATH
  t.onTestFinished(() => {
    process.env.PATH = originalPath
  })
  writeFileSync(
    join(root, "git"),
    `#!/bin/sh\ncase " $* " in *" status "*) printf edited >> '${file}';; esac\nPATH="${originalPath}" exec git "$@"\n`,
    { mode: 0o700 },
  )
  process.env.PATH = `${root}:${originalPath}`
  await assert.rejects(call({ ...save, repos: ["app"] }), /changed during save/)
  assert.equal(contents(), original + "edited")
  assert.equal(existsSync(file + ".lock"), false)
})

test("list reports open and damaged plans and counts completed and abandoned checkpoints", async t => {
  const { dir, call } = setup(t)
  const first = await call(save)
  for (const status of ["completed", "abandoned"]) {
    const plan = `${status}.md`
    writeFileSync(join(dir, plan), "closed plan")
    await call({ ...save, plan, task: `past task: ${status}` })
    await call({ action: "close", plan, status, rev: 1 })
  }
  writeFileSync(join(dir, "broken.md"), "text\n<!-- harness-checkpoint:v1 damaged -->\n")
  writeFileSync(join(dir, "untouched.md"), "no checkpoint")
  assert.deepEqual(await call({ action: "list" }), {
    open: [{ ...first, task: save.task }],
    damaged: [{ plan: "broken.md", error: "Unsafe or damaged plan" }],
    closed: 2,
  })
})

test("ordinary English and Korean engineering phrases are not credentials", async t => {
  const { call } = setup(t)
  const task = "add basic tests",
    next = "fix token: refresh handling"
  const effects = [
    "check bearer token validation",
    "test basic authentication",
    "review API key: rotation handling",
    "기본 테스트 추가",
    "token: 갱신 처리 수정",
    "Basic 인증 오류 확인",
    "asia-southeast1 배포 확인",
    "inspect packages/backend/src/services/authentication/requests/tests",
  ].map(step => ({ step, status: "planned" }))
  await call({ ...save, task, next, effects })
  const saved = await call(check)
  assert.equal(saved.task, task)
  assert.equal(saved.next, next)
  assert.deepEqual(saved.unfinished, effects)
})

test("links, traversal, input state injection, secret-like fields and damaged blocks fail closed", async t => {
  const { root, dir, file, call, contents } = setup(t)
  symlinkSync(file, join(dir, "link.md"))
  linkSync(file, join(dir, "hard.md"))
  for (const plan of ["link.md", "hard.md", "../keep.md", file, "missing.md"])
    await assert.rejects(call({ ...save, plan }))
  rmSync(join(dir, "hard.md"))
  symlinkSync(dir, join(root, ".review/link"))
  for (const path of ["app/tracked", ".review/../app/tracked", ".review/link/keep.md", `.agent/plans/${plan}`])
    await assert.rejects(call({ ...save, artifacts: [path] }))
  for (const task of [
    "two\nlines",
    "a".repeat(201),
    "Bearer demo123456",
    "Basic dXNlcjpwYXNz",
    "Basic dTpw",
    "Authorization: Bearer abc",
    "token: fake-token-123",
    "password: 'abc'",
    "password: demo",
    "인증 token=example",
    "ExampleKey1234567890/ExampleKey1234567890/ExampleKey1234567890==",
    "sk-abc123456789101112",
    "API_KEY=hidden",
    "ASIA1234567890ABCDEF",
    "ghp_abc123456789abcd",
    "postgres://user:pass@host",
  ]) {
    await assert.rejects(call({ ...save, task }), /secret-looking/)
    await assert.rejects(call({ ...save, effects: [{ step: task, status: "done" }] }), /secret-looking/)
  }
  await assert.rejects(call({ ...save, repos: [{ path: "app", head: "invented" }] }))
  await assert.rejects(call({ ...save, planDigest: "caller-supplied" }))
  assert.equal(contents(), original)
  await call(save)
  const good = contents()
  for (const bad of [good.replace("review fix", "wrong text"), good + good, good.split("<!-- /")[0] ?? good]) {
    writeFileSync(file, bad)
    await assert.rejects(call(check), /Damaged/)
    await assert.rejects(call({ ...save, rev: 1 }), /Damaged/)
    assert.equal(contents(), bad)
  }
})
