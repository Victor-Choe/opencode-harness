import { execFile } from "node:child_process"
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readlinkSync, readSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { promisify } from "node:util"
import { directory, oid, owned, refuse, relativePath } from "./git.js"

export const maxRepos = 32
const excluded = new Set(["node_modules", "vendor", "bower_components", "Pods", "venv", "__pycache__",
  "build", "dist", "out", "target", "coverage", "cache", "tmp", "temp", "DerivedData"])
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const decode = (data: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data)
const exec = promisify(execFile)

// Never return Git diagnostics, config values, or filesystem error messages.
export class Skip extends Error {}
export function reason(error: unknown) {
  return error instanceof Skip ? error.message : "unsafe, inaccessible or invalid path"
}

export function remaining(end: number) {
  const ms = end - Date.now()
  if (ms <= 0) throw new Skip("timeout")
  return ms
}

export function repoPath(path: unknown): asserts path is string {
  if (path === ".") return
  relativePath(path)
  const parts = path.split("/")
  if (path.startsWith(".agent/worktrees/")) parts.splice(0, 2)
  if (parts.some(p => p.startsWith(".") || excluded.has(p)))
    refuse("Excluded repository", "Choose a path from harness_repos")
}

export function filePath(path: unknown): asserts path is string {
  relativePath(path)
  if (path.split("/").includes(".git")) refuse("Invalid path", "Do not select Git metadata")
}

// Also check parents for staged/deleted paths, where there may be no current
// file to open. A missing parent is fine; a link or another checkout is not.
export function checkParents(cwd: string, path: string) {
  let dir = cwd
  for (const part of path.split("/").slice(0, -1)) {
    dir = join(dir, part)
    if (!stat(dir)) break
    owned(dir, true)
    if (stat(join(dir, ".git"))) throw new Skip("nested repository")
  }
}

// Linux openat equivalent. Pin every directory, not just the final component:
// a parent swapped for a symlink must not redirect an untracked read.
export function readFile(cwd: string, path: string, limit: number, metadata = false) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  let fd = openSync("/", flags | constants.O_DIRECTORY)
  const ref = () => `/proc/self/fd/${fd}`
  try {
    const parts = join(cwd, path).split("/").slice(1)
    const file = parts.pop()!
    let dir = "/"
    for (const part of parts) {
      const next = openSync(`${ref()}/${part}`, flags | constants.O_DIRECTORY)
      closeSync(fd)
      fd = next
      dir = join(dir, part)
      if (dir === cwd || dir.startsWith(cwd + "/")) {
        owned(ref() + "/.", true)
        if (!metadata && dir !== cwd && stat(`${ref()}/.git`)) throw new Skip("nested repository")
      }
    }
    const target = `${ref()}/${file}`
    const info = stat(target)
    if (info?.isSymbolicLink()) throw new Skip("symlink")
    if (info?.isDirectory()) throw new Skip("nested repository or directory")
    owned(target)
    const next = openSync(target, flags)
    closeSync(fd)
    fd = next
    const before = fstatSync(fd)
    if (!before.isFile() || before.nlink !== 1 || before.dev !== info?.dev || before.ino !== info.ino
      || before.uid !== info.uid || readlinkSync(ref()) !== join(cwd, path)) throw new Skip("unsafe file")
    if (before.size > limit) throw new Skip("oversized or byte limit")
    const data = Buffer.alloc(before.size)
    const n = readSync(fd, data, 0, data.length, 0)
    const after = fstatSync(fd)
    if (n !== before.size || after.ctimeMs !== before.ctimeMs || after.size !== before.size)
      throw new Skip("file changed during read")
    return { data, mode: before.mode & 0o100 ? "100755" : "100644" }
  } finally {
    closeSync(fd)
  }
}

// Separate from the mutating worktree helper: one deadline across commands,
// binary output for cat-file, no inherited Git context, shell or pager.
export async function run(cwd: string, end: number, args: string[], stdin?: string) {
  const timeout = Math.min(3000, remaining(end))
  try {
    const task = exec("git", ["--no-pager", "--no-optional-locks", "--literal-pathspecs",
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
      "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null", "-c", "diff.autoRefreshIndex=false",
      "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "submodule.recurse=false", ...args], {
      cwd, timeout, killSignal: "SIGKILL", encoding: "buffer", maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" },
    })
    task.child.stdin?.on("error", () => {}).end(stdin)
    return (await task).stdout
  } catch (error) {
    const { code, killed } = error as { code?: string; killed?: boolean }
    throw new Skip(code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "git output limit" : killed ? "git timeout" : `git ${args[0]} failed`)
  }
}

async function config(dir: string, name: string, end: number) {
  const file = join(dir, name)
  if (!stat(file)) return
  owned(file)
  // Check raw keys before Git discovers the checkout or follows any include.
  const keys = decode(await run("/", end, ["config", "--no-includes", "--file", file, "-z", "--name-only", "--list"]))
  if (keys.split("\0").some(k => /^(?:include(?:if)?\.|hook\.|filter\.|core\.(?:worktree|splitindex)|extensions\.partialclone|remote\..*\.(?:promisor|partialclonefilter))/i.test(k)))
    throw new Skip("unsafe Git config (include, hook, filter, redirected, split or partial checkout)")
}

export async function inspect(root: string, repo: string, end: number) {
  repoPath(repo)
  const cwd = repo === "." ? root : directory(root, repo)
  owned(cwd, true)
  if (realpathSync(cwd) !== cwd) throw new Skip("linked checkout")
  const marker = join(cwd, ".git")
  let admin = marker, common = marker
  if (stat(marker)?.isFile()) {
    const pointer = (dir: string, name: string) => decode(readFile(dir, name, 4096, true).data).replace(/\r?\n$/, "")
    const value = pointer(cwd, ".git")
    if (!value.startsWith("gitdir: ")) throw new Skip("invalid gitfile")
    admin = resolve(cwd, value.slice(8))
    const path = relative(root, admin)
    if (path.includes(".git/modules/")) throw new Skip("submodule checkout")
    if (!/(?:^|\/)\.git\/worktrees\/[^/]+$/.test(path) || admin !== value.slice(8))
      throw new Skip("foreign or unsupported gitfile")
    directory(root, path)
    common = dirname(dirname(admin))
    repoPath(relative(root, dirname(common)) || ".")
    if (pointer(admin, "gitdir") !== marker || pointer(admin, "commondir") !== "../..")
      throw new Skip("worktree registration mismatch")
    owned(join(common, "HEAD"))
  }
  owned(common, true)
  if (stat(join(common, "commondir"))) throw new Skip("redirected Git directory")
  for (const dir of ["objects", "refs"]) owned(join(common, dir), true)
  for (const dir of ["objects/info", "objects/pack", "info"])
    if (stat(join(common, dir))) owned(join(common, dir), true)
  if (stat(join(common, "objects/info/alternates"))) throw new Skip("alternate object store")
  for (const file of ["packed-refs", "info/exclude", "info/attributes"])
    if (stat(join(common, file))) owned(join(common, file))
  owned(join(admin, "HEAD"))
  if (stat(join(admin, "index"))) owned(join(admin, "index"))
  await config(common, "config", end)
  await config(admin, "config.worktree", end)
  if (common !== admin && decode(await run(dirname(common), end, ["rev-parse", "--show-toplevel"])) !== dirname(common) + "\n")
    throw new Skip("missing main checkout")
  const git = async (...args: string[]) => decode(await run(cwd, end, args))
  const paths = await git("rev-parse", "--show-toplevel", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir")
  if (paths !== `${cwd}\n${admin}\n${common}\n`) throw new Skip("unexpected Git directories")
  return { repo, cwd, admin, git }
}

type Checkout = Awaited<ReturnType<typeof inspect>>
export async function discover(root: string, end: number) {
  const repos: Checkout[] = [], skipped: { repo: string; reason: string }[] = []
  const queue = ["."]
  const limits = new Set<string>()
  let entries = 0
  const skip = (repo: string, why: string) => {
    if (skipped.length < 32) skipped.push({ repo, reason: why })
    else limits.add("skipped")
  }
  for (const repo of queue) {
    if (Date.now() >= end) { limits.add("time"); break }
    if (repos.length >= maxRepos) { limits.add("repos"); break }
    if (entries >= 100_000) break
    try {
      const cwd = repo === "." ? root : directory(root, repo)
      owned(cwd, true)
      if (realpathSync(cwd) !== cwd) throw new Skip("linked directory")
      if (repo !== ".agent" && repo !== ".agent/worktrees" && stat(join(cwd, ".git"))) {
        try { repos.push(await inspect(root, repo, end)) } catch (e) { skip(repo, reason(e)) }
      }
      const dir = opendirSync(cwd)
      try {
        for (let d = dir.readSync(); d; d = dir.readSync()) {
          if (++entries >= 100_000) { limits.add("entries"); break }
          if (Date.now() >= end) { limits.add("time"); break }
          if (!d.isDirectory() || excluded.has(d.name)) continue
          const path = join(repo, d.name)
          if (repo === ".agent" ? d.name !== "worktrees" : d.name.startsWith(".") && path !== ".agent") continue
          if (queue.length >= 4096) { limits.add("directories"); continue }
          if (path.split("/").length > 8) { limits.add("depth"); continue }
          try { relativePath(path); queue.push(path) } catch { skip(path, "unsupported path") }
        }
      } finally { dir.closeSync() }
    } catch (e) { skip(repo, reason(e)) }
  }
  return { repos, skipped, truncated: [...limits].join(",") || false }
}

export type Entry = {
  path: string; from?: string; xy: string; h?: string; i?: string; w?: string
  head?: string; index?: string; skipped?: string
}
const operations = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD",
  "REVERT_HEAD", "BISECT_LOG", "BISECT_START", "sequencer", "index.lock", "HEAD.lock"]

export async function status({ repo, cwd, admin, git }: Checkout, renames = true) {
  // Even `ls-files` freshens sharedindex.* mtimes without optional locks.
  // `update-index --split-index` need not set core.splitIndex.
  const dir = opendirSync(admin)
  try {
    for (let i = 0, d = dir.readSync(); d; i++, d = dir.readSync()) {
      if (i >= 4096) throw new Skip("Git directory entry limit")
      if (d.name.startsWith("sharedindex.")) throw new Skip("split index")
    }
  } finally { dir.closeSync() }
  const index = await git("ls-files", "-v", "--stage", "-z")
  if (/(?:^|\0)[a-zS] /.test(index)) throw new Skip("hidden index entries")
  const raw = await git("status", "--porcelain=v2", "--branch", "--no-ahead-behind", "-z",
    "--untracked-files=all", "--ignore-submodules=all", renames ? "--find-renames=50%" : "--no-renames")
  const lines = raw.split("\0")
  const hash = lines.find(s => s.startsWith("# branch.oid "))?.slice(13)
  const branch = lines.find(s => s.startsWith("# branch.head "))?.slice(14)
  if (!hash || !branch || (hash !== "(initial)" && !oid.test(hash))) throw new Skip("unknown HEAD")
  const head = hash === "(initial)" ? null : hash
  const files = new Map<string, Entry>()
  for (let n = 0; n < lines.length; n++) {
    if (files.size > 16_384) throw new Skip("changed file limit")
    const line = lines[n]!
    if (!line || line.startsWith("# ")) continue
    if (line.startsWith("? ")) {
      const path = line.slice(2).replace(/\/$/, "")
      const prior = files.get(path)
      files.set(path, { ...prior, path, xy: (prior?.xy[0] ?? "?") + "?", w: "100644",
        skipped: line.endsWith("/") ? "nested repository" : prior?.skipped })
      continue
    }
    const conflict = /^u (\S+) (?:\S+ ){8}(.+)$/s.exec(line)
    if (conflict) {
      files.set(conflict[2]!, { path: conflict[2]!, xy: conflict[1]!, skipped: "conflict" })
      continue
    }
    const match = /^([12]) (\S+) \S+ (\d+) (\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) (.+)$/s.exec(line)
    if (!match) throw new Skip("unknown Git status")
    const [, kind, xy, h, i, w, before, after, tail] = match
    const path = kind === "2" ? tail!.slice(tail!.indexOf(" ") + 1) : tail!
    const from = kind === "2" ? lines[++n] : undefined
    files.set(path, { path, from, xy: xy!, h, i, w, head: before, index: after,
      skipped: [h, i, w].includes("160000") ? "gitlink" : [h, i, w].includes("120000") ? "symlink" : undefined })
  }
  // --ignore-submodules=all avoids inspecting submodule worktrees, but hides
  // some staged gitlinks too. Recover those from the superproject only.
  const links = new Map<string, string>()
  for (const line of index.split("\0")) {
    const m = /^H 160000 (\w+) 0\t(.+)$/s.exec(line)
    if (m) links.set(m[2]!, m[1]!)
  }
  if (head) {
    for (const line of (await git("ls-tree", "-r", "-z", head)).split("\0")) {
      const m = /^160000 commit (\w+)\t(.+)$/s.exec(line)
      if (!m) continue
      const path = m[2]!, id = links.get(path)
      links.delete(path)
      if (id !== m[1] && (!files.has(path) || files.get(path)?.xy === "??"))
        files.set(path, { path, xy: id ? "M." : "D.", skipped: "gitlink" })
    }
  }
  for (const path of links.keys()) if (!files.has(path)) files.set(path, { path, xy: "A.", skipped: "gitlink" })
  const operation = operations.find(name => stat(join(admin, name))) ?? null
  return { cwd, git, files: [...files.values()], info: { repo, branch: branch === "(detached)" ? null : branch,
    head, unborn: !head, operation, submodules: /(?:^|\0). 160000 /.test(index) ? "ignored" : undefined } }
}

export type State = Awaited<ReturnType<typeof status>>

// No -w: compute the virtual empty tree in the checkout's object format.
export async function emptyTree({ git }: State) {
  return (await git("hash-object", "-t", "tree", "--stdin")).trim()
}
