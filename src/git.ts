import { execFile } from "node:child_process"
import { lstatSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import type { Plugin } from "@opencode/plugin"

export type Assert = Plugin.Context["permission"]["assert"]
export type Context = { sessionID: string; agent: string; id: string; messageID: string; signal?: AbortSignal }

export async function permit(assert: Assert, ctx: Context, action: string, resource: string) {
  const { sessionID, agent, id, messageID } = ctx
  await assert({ sessionID, agent, action, resources: [resource], save: [], source: { type: "tool", id, messageID } })
  ctx.signal?.throwIfAborted()
}

export function refuse(reason: string, step: string): never {
  throw new Error(`${reason}. ${step}.`)
}

export function relativePath(path: unknown): asserts path is string {
  if (typeof path !== "string" || path.length > 512 || path.includes("\\")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control characters in paths.
    || /[\x00-\x1f\x7f:*?]/.test(path) || path.split("/").some(p => !p || p === "." || p === ".." || p.startsWith("-")))
    refuse("Invalid path", "Use a workspace-relative path without flags or traversal")
}

export function owned(path: string, directory = false) {
  const s = lstatSync(path, { throwIfNoEntry: false })
  if (!s || !(directory ? s.isDirectory() : s.isFile() && s.nlink === 1)
    || (process.getuid && s.uid !== process.getuid()))
    refuse("Missing, linked or foreign path", "Inspect ownership and restore the original unlinked path")
  return s
}

// Check components before resolving them; in particular, don't follow a link to
// another checkout. Only a prospective worktree may have absent parents.
export function directory(root: string, path: string, prospective = false) {
  relativePath(path)
  owned(root, true)
  if (realpathSync(root) !== resolve(root)) refuse("Linked workspace", "Open the physical workspace directory")
  let dir = root
  for (const part of path.split("/")) {
    dir = join(dir, part)
    if (prospective && !lstatSync(dir, { throwIfNoEntry: false })) break
    owned(dir, true)
  }
  return join(root, path)
}

const exec = promisify(execFile)
async function run(cwd: string, args: string[], predicate = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, {
    LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  })
  try {
    const { stdout } = await exec("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
      "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "submodule.recurse=false", ...args,
    ], { cwd, env, timeout: 20_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" })
    return new TextDecoder("utf-8", { fatal: true }).decode(stdout)
  } catch (error) {
    const { code, killed } = error as { code?: number | string; killed?: boolean }
    if (predicate && code === 1 && !killed) return
    // Git diagnostics can carry local paths, filter output and credentials.
    refuse(`git ${args[0]} failed (${killed ? "timeout" : code ?? "invalid output"})`, "Inspect the checkout manually")
  }
}

export async function git(cwd: string, ...args: string[]) {
  return (await run(cwd, args))!
}

export async function gitTest(cwd: string, ...args: string[]) {
  return (await run(cwd, args, true)) !== undefined
}

export const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

// Main checkouts have a private .git directory. For a linked checkout
// require the expected common directory and a real per-worktree admin dir.
export async function checkout(root: string, path: string, main?: string) {
  const cwd = directory(root, path)
  owned(join(cwd, ".git"), !main)
  const common = join(root, main ?? path, ".git")
  const [top, admin, shared] = (await git(cwd, "rev-parse", "--show-toplevel", "--absolute-git-dir",
    "--path-format=absolute", "--git-common-dir")).split("\n")
  const prefix = join(common, "worktrees") + "/"
  if (top !== cwd || shared !== common || !admin || (main
    ? !admin.startsWith(prefix) || admin.slice(prefix.length).includes("/") : admin !== common))
    refuse("Not the expected Git top level", "Select the original workspace checkout")
  if (main) {
    owned(join(common, "worktrees"), true)
    owned(admin, true)
  }
  return { cwd, admin }
}

const operations = ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG",
  "BISECT_START", "rebase-merge", "rebase-apply", "sequencer", "index.lock", "HEAD.lock"]

export async function state({ cwd, admin }: Awaited<ReturnType<typeof checkout>>, ignored = false) {
  const operation = operations.find(file => lstatSync(join(admin, file), { throwIfNoEntry: false })) ?? null
  // Even read-only status can run a clean filter, including in a submodule
  // with its own configuration. Preflight must not run it before approval.
  if (await gitTest(cwd, "config", "--get-regexp", "^filter\\..*\\.(process|clean|smudge)$"))
    refuse("External Git filters configured", "Inspect this checkout and its filters manually")
  if (await gitTest(cwd, "config", "--name-only", "--get-regexp", "^hook\\..*\\.command$"))
    refuse("Git config hooks defined", "Inspect and remove configured hooks from this checkout manually")
  const index = await git(cwd, "ls-files", "-v", "--stage", "-z")
  if (/(?:^|\0). 160000 /.test(index))
    refuse("Checkout contains a submodule", "Review the nested repositories manually")
  // status alone can silently omit local edits to assume-unchanged or sparse entries.
  if (/(?:^|\0)[a-zS] /.test(index))
    refuse("Hidden index entries", "Inspect assume-unchanged and skip-worktree flags manually")
  // attr:filter misses filter=lfs; excluding unset attributes returns every
  // tracked path with any filter value, even without local filter config.
  if (await git(cwd, "ls-files", "-z", "--", ":(exclude,attr:!filter)"))
    refuse("Tracked files carry filter attributes", "Inspect .gitattributes and local filters manually")
  // matching collapses ignored directories instead of listing every file.
  const raw = await git(cwd, "status", "--porcelain=v2", "--branch", "--no-ahead-behind", "-z",
    "--untracked-files=all", "--no-renames", "--ignore-submodules=none", ...ignored ? ["--ignored=matching"] : [])
  const lines = raw.split("\0")
  const head = lines.find(s => s.startsWith("# branch.oid "))?.slice(13)
  const name = lines.find(s => s.startsWith("# branch.head "))?.slice(14)
  if (!head || !oid.test(head) || !name) refuse("No HEAD commit", "Choose a checkout with an existing commit")
  const branch = name === "(detached)" ? null : name
  const paths: string[] = []
  let untracked = 0, excluded = 0
  for (const line of lines) {
    if (!line || line.startsWith("# ")) continue
    if (line.startsWith("! ")) { excluded++; continue }
    if (line.startsWith("? ")) { untracked++; paths.push(line.slice(2)); continue }
    // v2 records include the index object IDs and modes; -z leaves paths literal.
    const path = /^(?:1 (?:\S+ ){7}|u (?:\S+ ){9})(.+)$/s.exec(line)?.[1]
    if (!path) refuse("Unknown Git status", "Inspect git status manually")
    paths.push(path)
  }
  return { raw: lines.filter(s => !s.startsWith("# ")).join("\0"), paths,
    summary: { branch, head, operation, dirty: paths.length - untracked, untracked, ignored: excluded } }
}
