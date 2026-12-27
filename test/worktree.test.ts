import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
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
import { build } from "./fixture.ts"

const { worktreeTool }: typeof import("../src/worktree.js") = await import(join(build, "worktree.js"))
const ctx: Context = { sessionID: "ses_test", agent: "lead", id: "tool", messageID: "msg" }
const repo = "apps/repo",
  id = "fix-1",
  path = `.agent/worktrees/${repo}--${id}`

// >8 MiB of git status --ignored output, still quick to create and clean up.
function hugeIgnored(dir: string) {
  const nested = join(dir, "ignored", "d".repeat(200), "d".repeat(200), "d".repeat(200))
  const name = "f".repeat(200),
    leaves: string[] = []
  for (let i = 0; i < 20; i++) {
    const leaf = join(nested, String(i).padStart(2, "0"))
    mkdirSync(leaf, { recursive: true })
    leaves.push(leaf)
  }
  for (let i = 0; i < 12000; i++) {
    const leaf = leaves[i % leaves.length]
    if (!leaf) throw new Error("Missing ignored directory")
    writeFileSync(join(leaf, name + String(i).padStart(5, "0")), "")
  }
}

function setup(t: TestContext) {
  const base = join(tmpdir(), "opencode")
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, "h578-2-wt-"))
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const main = join(root, repo),
    tree = join(root, path)
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd, env, encoding: "utf8" },
    ).trim()
  git(root, "init", "-b", "main", "-q", repo)
  writeFileSync(join(main, "original"), "main")
  writeFileSync(join(main, ".gitignore"), "ignored/\n")
  git(main, "add", ".")
  git(main, "commit", "-qm", "base")
  const requests: Parameters<Assert>[0][] = []
  const call = async (
    action: string,
    input: Record<string, unknown> = {},
    permit: Assert = async request => {
      requests.push(request)
    },
  ) => {
    const result = await worktreeTool(root, permit).execute(
      { action, repo, ...(action === "list" ? {} : { id }), ...input },
      ctx,
    )
    return JSON.parse(result.content)
  }
  return { root, main, tree, call, git, requests }
}

test("nested worktree lifecycle, exact permissions, no hooks or inherited Git context, user merges", async t => {
  const { root, main, tree, call, git, requests } = setup(t)
  const hook = join(root, "hook")
  for (const name of ["post-checkout", "reference-transaction", "post-index-change"])
    writeFileSync(join(main, ".git/hooks", name), `#!/bin/sh\ntouch '${hook}'\n`, { mode: 0o700 })
  const head = git(main, "rev-parse", "HEAD")
  const mainIndex = join(main, ".git/index")
  const before = statSync(mainIndex).mtimeMs
  const original = process.env.GIT_DIR
  process.env.GIT_DIR = join(root, "bogus-git-dir")
  t.onTestFinished(() => {
    if (original === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = original
  })
  const created = await call("create")
  assert.equal(created.path, path)
  assert.equal(created.workdir, tree)
  assert.match(
    created.handoff,
    /absolute workdir.*sessions at workspace root.*limit writes to workdir.*\.agent and \.review are shared/,
  )
  assert.match(
    created.handoff,
    /Static checks only.*No services, installs, migrations, secrets, dependency copying or native worktree tools/,
  )
  assert.match(created.handoff, /Commit here only if the user agreed/)
  assert.equal(created.branch, "harness/fix-1")
  assert.equal(created.base, head)
  assert.equal(created.contained, true)
  assert.equal(created.commits, 0)
  assert.equal(statSync(mainIndex).mtimeMs, before)
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0], {
    sessionID: ctx.sessionID,
    agent: ctx.agent,
    action: "harness_worktree",
    resources: [`create ${tree}`],
    save: [],
    source: { type: "tool", id: ctx.id, messageID: ctx.messageID },
  })
  assert.deepEqual((await call("list")).worktrees, [{ path, branch: created.branch, head, locked: true }])
  writeFileSync(join(tree, "original"), "change")
  assert.equal((await call("check")).dirty, 1)
  git(tree, "commit", "-qam", "isolated")
  assert.equal(git(main, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(main, "original"), "utf8"), "main")
  assert.equal(git(main, "status", "--porcelain"), "")
  assert.equal(existsSync(hook), false)
  const check = await call("check")
  assert.equal(check.handoff, undefined)
  assert.equal(check.workdir, undefined)
  assert.equal(check.commits, 1)
  assert.equal(check.main.head, head)
  assert.equal(check.contained, false)
  await assert.rejects(call("remove"), /Unmerged/)
  git(main, "merge", "--ff-only", "-q", created.branch)
  assert.equal((await call("check")).contained, true)
  assert.deepEqual(await call("remove"), { removed: path, deleted: created.branch })
  assert.deepEqual(requests.at(-1)?.resources, [`remove ${tree}`])
  assert.deepEqual(requests.at(-1)?.save, [])
  assert.equal(existsSync(tree), false)
  assert.equal(git(main, "branch", "--list", created.branch), "")
  assert.equal(existsSync(hook), false)
})

test("a squash merge has matching content but does not authorize removal of an uncontained HEAD", async t => {
  const { main, tree, call, git, requests } = setup(t)
  const { branch } = await call("create")
  writeFileSync(join(tree, "original"), "isolated")
  git(tree, "commit", "-qam", "isolated")
  git(main, "merge", "--squash", "-q", branch)
  git(main, "commit", "-qm", "squashed")
  assert.equal(git(main, "rev-parse", "HEAD^{tree}"), git(tree, "rev-parse", "HEAD^{tree}"))
  assert.equal((await call("check")).contained, false)
  const before = requests.length
  await assert.rejects(call("remove"), /Unmerged worktree HEAD/)
  assert.equal(requests.length, before)
  assert.equal((await call("list")).worktrees[0].locked, true)
})

test("rejects traversal, flags, wrong checkout, links, empty repos and occupied targets before asking", async t => {
  const { root, main, tree, call, git, requests } = setup(t)
  mkdirSync(join(main, "sub"))
  symlinkSync(join(root, "apps"), join(root, "alias"))
  git(root, "init", "-q", "unborn")
  for (const input of [
    ...[
      ".",
      "",
      "..",
      "apps/../apps/repo",
      "/tmp",
      "--git-dir",
      "apps/-flag",
      "alias/repo",
      "unborn",
      `${repo}/sub`,
    ].map(repo => ({ repo })),
    ...["..", "../escape", "A", "--force", "a b", "a--b", "a/b", "x".repeat(49)].map(id => ({ id })),
  ])
    await assert.rejects(call("create", input), /Invalid|Missing|No HEAD/)
  symlinkSync(main, join(root, ".agent"))
  await assert.rejects(call("create"), /linked/)
  rmSync(join(root, ".agent"))
  mkdirSync(tree, { recursive: true })
  await assert.rejects(call("create"), /exists/)
  rmSync(tree, { recursive: true })
  symlinkSync(join(root, "missing"), tree)
  await assert.rejects(call("create"), /exists/)
  rmSync(tree)
  git(main, "branch", "harness/fix-1")
  await assert.rejects(call("create"), /Branch already exists/)
  assert.equal(requests.length, 0)
})

test("tracked, untracked and in-progress state block create and remove; ignored files block removal", async t => {
  const { main, tree, call, git } = setup(t)
  for (const [dir, action] of [
    [main, "create"],
    [tree, "remove"],
  ] as const) {
    writeFileSync(join(dir, "original"), "dirty")
    await assert.rejects(call(action), /1 tracked/)
    writeFileSync(join(dir, "original"), "main")
    writeFileSync(join(dir, "new"), "keep")
    await assert.rejects(call(action), /1 untracked/)
    rmSync(join(dir, "new"))
    const op = join(git(dir, "rev-parse", "--absolute-git-dir"), "sequencer")
    mkdirSync(op)
    await assert.rejects(call(action), /Operation in progress/)
    rmSync(op, { recursive: true })
    git(dir, "update-index", "--assume-unchanged", "original")
    await assert.rejects(call(action), /Hidden index/)
    git(dir, "update-index", "--no-assume-unchanged", "original")
    mkdirSync(join(dir, "ignored"))
    writeFileSync(join(dir, "ignored/private"), "keep")
    if (dir === main) {
      assert.equal("ignored" in (await call("create")).main, false)
      assert.equal(existsSync(join(tree, "ignored")), false)
    } else {
      assert.equal((await call("check")).ignored, 1)
      await assert.rejects(call("remove"), /Ignored files/)
      assert.equal(readFileSync(join(tree, "ignored/private"), "utf8"), "keep")
    }
  }
})

test("foreign locks, branch mismatches, moved and symlinked checkouts are never removed", async t => {
  const { tree, main, call, git } = setup(t)
  await call("create")
  git(tree, "switch", "-qc", "other")
  await assert.rejects(call("remove"), /branch mismatch/)
  git(tree, "switch", "-q", "harness/fix-1")
  renameSync(tree, tree + "-real")
  symlinkSync(tree + "-real", tree)
  await assert.rejects(call("remove"), /linked/)
  rmSync(tree)
  renameSync(tree + "-real", tree)
  git(main, "worktree", "unlock", tree)
  await assert.rejects(call("remove"), /unlocked/)
  git(main, "worktree", "lock", "--reason", "foreign", tree)
  await assert.rejects(call("remove"), /foreign/)
  git(main, "worktree", "unlock", tree)
  git(main, "worktree", "move", tree, tree + "-moved")
  await assert.rejects(call("remove"), /moved/)
  assert.equal(existsSync(tree + "-moved"), true)
})

test("rejection propagates unchanged; approval does not race a new change into removal", async t => {
  const { root, main, tree, call, git } = setup(t)
  const reject = new Error("permission denied")
  const denied = async () => {
    throw reject
  }
  await assert.rejects(call("create", {}, denied), error => error === reject)
  assert.equal(existsSync(join(root, ".agent")), false)
  assert.equal(git(main, "branch", "--list", "harness/*"), "")
  await assert.rejects(
    call("create", {}, async () => {
      git(main, "commit", "--allow-empty", "-qm", "moved")
    }),
    /HEAD changed/,
  )
  await call("create")
  const registration = git(main, "worktree", "list", "--porcelain")
  await assert.rejects(call("remove", {}, denied), error => error === reject)
  await assert.rejects(
    call("remove", {}, async () => writeFileSync(join(tree, "saved"), "new")),
    /untracked/,
  )
  assert.equal(git(main, "worktree", "list", "--porcelain"), registration)
  assert.equal(readFileSync(join(tree, "saved"), "utf8"), "new")
})

test("preflight never invokes a configured clean filter or recurses into a submodule", async t => {
  const { root, main, call, git, requests } = setup(t)
  git(main, "config", "filter.probe.clean", `touch '${join(root, "probe")}'; cat`)
  writeFileSync(join(main, ".gitattributes"), "original filter=probe\n")
  writeFileSync(join(main, "original"), "edit")
  await assert.rejects(call("create"), /filters configured/)
  assert.equal(existsSync(join(root, "probe")), false)
  git(main, "config", "--unset", "filter.probe.clean")
  git(main, "update-index", "--add", "--cacheinfo", `160000,${git(main, "rev-parse", "HEAD")},nested`)
  await assert.rejects(call("create"), /submodule/)
  assert.equal(requests.length, 0)
})

test("failed removal re-locks; post-removal branch failure reports the retained ref", async t => {
  const { root, main, tree, call, git } = setup(t)
  await call("create")
  const original = process.env.PATH
  const shim = join(root, "git")
  function fail(command: string) {
    writeFileSync(
      shim,
      `#!/bin/sh\ncase " $* " in *" ${command} "*) exit 42;; esac\nPATH="${original}" exec git "$@"\n`,
      { mode: 0o700 },
    )
  }
  process.env.PATH = `${root}:${original}`
  t.onTestFinished(() => {
    process.env.PATH = original
  })
  fail("worktree remove")
  await assert.rejects(call("remove"), /re-locked/)
  assert.equal((await call("check")).path, path)
  assert.equal((await call("list")).worktrees[0].locked, true)
  fail("branch -d")
  await assert.rejects(call("remove"), /Worktree removed.*not confirmed/)
  assert.equal(existsSync(tree), false)
  assert.match(git(main, "branch", "--list", "harness/*"), /harness\/fix-1/)
})

test("large ignored trees do not break create, check or remove and worktree ignored dirs collapse", async t => {
  const { main, tree, call } = setup(t)
  hugeIgnored(main)
  const created = await call("create")
  assert.equal("ignored" in created.main, false)
  assert.equal(existsSync(join(tree, "ignored")), false)
  const checked = await call("check")
  assert.equal(checked.ignored, 0)
  assert.equal("ignored" in checked.main, false)
  assert.deepEqual(await call("remove"), { removed: path, deleted: "harness/fix-1" })
  await call("create")
  renameSync(join(main, "ignored"), join(tree, "ignored"))
  const moved = await call("check")
  assert.equal(moved.ignored, 1)
  assert.equal("ignored" in moved.main, false)
  await assert.rejects(call("remove"), /Ignored files in worktree/)
  assert.equal(existsSync(join(tree, "ignored")), true)
})

test("worktree changes after approval and before removal are refused with the original lock restored", async t => {
  const { root, main, tree, call, git } = setup(t)
  const { base } = await call("create")
  const original = process.env.PATH
  const shim = join(root, "git")
  writeFileSync(
    shim,
    `#!/bin/sh
case " $* " in
  *" worktree unlock "*)
    PATH="${original}" git "$@" || exit $?
    mkdir -p '${tree}/ignored'
    printf keep > '${tree}/ignored/late'
    exit 0;;
esac
PATH="${original}" exec git "$@"
`,
    { mode: 0o700 },
  )
  process.env.PATH = `${root}:${original}`
  t.onTestFinished(() => {
    process.env.PATH = original
  })
  await assert.rejects(call("remove"), /changed before removal/)
  assert.equal(readFileSync(join(tree, "ignored/late"), "utf8"), "keep")
  const registration = git(main, "worktree", "list", "--porcelain")
  assert.ok(registration.includes(`worktree ${join(root, path)}`))
  assert.ok(registration.includes(`locked harness:v1:${repo}:${id}:${base}`))
  assert.equal((await call("list")).worktrees[0].locked, true)
})

test("tracked files with a filter attribute are refused before approval without local filter config", async t => {
  const { main, call, git, requests } = setup(t)
  writeFileSync(join(main, ".gitattributes"), "original filter=lfs\n")
  git(main, "add", ".gitattributes")
  git(main, "commit", "-qm", "attributes")
  await assert.rejects(call("create"), /filter attributes/)
  assert.equal(requests.length, 0)
})

test("config-defined Git hooks are refused before approval", async t => {
  const { main, call, git, requests } = setup(t)
  git(main, "config", "hook.probe.command", "true")
  await assert.rejects(call("create"), /config hooks defined/)
  assert.equal(requests.length, 0)
})
