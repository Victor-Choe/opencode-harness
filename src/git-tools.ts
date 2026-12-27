import { createHmac, randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"
import { join, resolve } from "node:path"
import { permit, refuse, type Assert, type Context } from "./git.js"
import { checkParents, discover, emptyTree, filePath, inspect, maxRepos, readFile, reason, remaining, repoPath, Skip, status, type State } from "./inspect.js"
import { allowed, diff } from "./patch.js"

const modes = ["combined", "staged", "unstaged"]
const paths = { type: "array", items: { type: "string" }, minItems: 1, maxItems: maxRepos, uniqueItems: true }
const bool = { type: "boolean" }
const hints = ["package.json", "pnpm-workspace.yaml", "pyproject.toml", "go.mod", "Cargo.toml", "Makefile",
  "README.md", "AGENTS.md", "CLAUDE.md", "src/index.ts", "src/main.ts", "index.js", "main.py", "main.go",
  "pipeline.py", "app/_layout.tsx"]
const checks = ["check", "test", "test:run", "lint", "typecheck", "type-check", "build"]
const ttl = 30 * 60_000
const note = "Compare covers only repos captured in the baseline. Changes may come from anyone; no actor attribution."

function invalid(): never {
  refuse("Invalid Git tool input", "Use only the documented fields and workspace-relative repositories")
}

function list(value: unknown, check: (path: unknown) => void): asserts value is string[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || !value.length || value.length > maxRepos || new Set(value).size !== value.length) invalid()
  for (const path of value) check(path)
}

function summary({ info, files }: State, paths: boolean) {
  let staged = 0, unstaged = 0, deleted = 0, untracked = 0, conflicted = 0
  for (const { xy, skipped } of files) {
    if (skipped === "conflict") { conflicted++; continue }
    if (!".?".includes(xy[0]!)) staged++
    if (!".?".includes(xy[1]!)) unstaged++
    if (xy.includes("D")) deleted++
    if (xy[1] === "?") untracked++
  }
  return { ...info, staged, unstaged, deleted, untracked, conflicted,
    ...paths && { paths: files.slice(0, 64).map(({ path, from, xy }) => ({ path, from, xy })), truncated: files.length > 64 } }
}

type Print = { digest?: string; deleted?: boolean; unknown?: string }
type Snapshot = { head: string | null; files: Map<string, Print>; truncated: boolean }
type Baseline = { expires: number; repos: Map<string, Snapshot>; skipped: Failure[]; truncated: boolean | string }
type Failure = { repo: string; reason: string }

// Only dirty/untracked paths need worktree fingerprints. HEAD movement is
// reported separately, even when both checkouts were completely clean.
function snapshot({ cwd, info, files }: State, key: Buffer, end: number, budget: { files: number; bytes: number }) {
  const prints = new Map<string, Print>()
  for (const entry of files) {
    if (budget.files <= 0) break
    remaining(end)
    budget.files--
    const { path, skipped } = entry
    if (skipped) { prints.set(path, { unknown: skipped }); continue }
    try {
      filePath(path)
      const hmac = createHmac("sha256", key).update(JSON.stringify(entry))
      if (entry.w !== "000000") {
        const { data, mode } = readFile(cwd, path, Math.min(budget.bytes, 1024 * 1024))
        budget.bytes -= data.length
        hmac.update(mode).update(data)
      }
      prints.set(path, { digest: hmac.digest("hex"), deleted: entry.w === "000000" })
    } catch (error) { prints.set(path, { unknown: reason(error) }) }
  }
  return { head: info.head, files: prints, truncated: prints.size < files.length }
}

export async function fingerprint(root: string, repo: string, key: Buffer, end: number) {
  const state = await status(await inspect(root, repo, end), false)
  if (state.info.operation || state.info.submodules) return
  const print = snapshot(state, key, end, { files: 256, bytes: 8 * 1024 * 1024 })
  if (print.truncated || [...print.files.values()].some(file => !file.digest)) return
  remaining(end)
  return createHmac("sha256", key).update(JSON.stringify([state.info, ...print.files])).digest("hex")
}

async function compare(state: State, after: Snapshot, before?: Snapshot) {
  const headMoved = before && before.head !== after.head
  const info = { repo: state.info.repo, head: after.head, before: before?.head, headMoved }
  const committed = new Map<string, string>()
  let truncated = !!before?.truncated || after.truncated
  if (before && headMoved) {
    try {
      const args = [before.head ?? await emptyTree(state), after.head ?? await emptyTree(state)]
      const fields = (await state.git("diff-tree", "-r", "--name-status", "-z", "--no-commit-id", "--no-renames",
        "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", ...args, "--")).split("\0")
      for (let i = 0; fields[i]; i += 2) {
        if (committed.size >= 1024) { truncated = true; break }
        committed.set(fields[i + 1]!, fields[i]!)
      }
    } catch (e) {
      return { ...info, unknown: [{ reason: `commit comparison unavailable: ${reason(e)}` }], truncated }
    }
  }
  const changes = [], unknown = []
  for (const path of new Set([...before?.files.keys() ?? [], ...after.files.keys(), ...committed.keys()])) {
    const a = before?.files.get(path), b = after.files.get(path)
    const why = a?.unknown ?? b?.unknown ?? ((!a && before?.truncated || !b && after.truncated) ? "file limit" : undefined)
    if (why) { unknown.push({ path, reason: why }); continue }
    const commit = committed.get(path)
    if (!before || !commit && a?.digest === b?.digest) continue
    let change: string
    if (b) change = b.deleted ? "deleted" : a ? "changed" : "new change"
    else if (commit) change = commit === "D" ? "deleted" : "committed"
    else {
      try {
        checkParents(state.cwd, path)
        change = lstatSync(join(state.cwd, path), { throwIfNoEntry: false }) ? "reverted" : "deleted"
      } catch (e) { unknown.push({ path, reason: reason(e) }); continue }
    }
    changes.push({ path, change, committed: commit ? true : undefined })
  }
  return { ...info,
    ...before ? { changes: changes.slice(0, 64) } : { captured: after.files.size - unknown.length },
    unknown: unknown.slice(0, 64), truncated: truncated || changes.length > 64 || unknown.length > 64 }
}

export function gitTools(workspace: string, assert: Assert, directory = workspace, project = directory, stopped?: AbortSignal) {
  const root = resolve(workspace)
  const key = randomBytes(32)
  const baselines = new Map<string, Baseline>()

  // Live hints only: never run scripts, follow links or print manifest values.
  async function inventory(cwd: string, ctx: Context) {
    const files = [], skipped = []
    let scripts: string[] | undefined
    for (const path of hints) {
      ctx.signal?.throwIfAborted()
      if (await allowed(cwd, { path }, assert, ctx, directory, project)) { skipped.push(path); continue }
      try {
        checkParents(cwd, path)
        const stat = lstatSync(join(cwd, path), { throwIfNoEntry: false })
        if (!stat) continue
        if (!stat.isFile() || stat.nlink !== 1) throw new Skip("unsafe file")
      } catch { skipped.push(path); continue }
      if (path === "package.json") {
        try {
          const manifest = JSON.parse(readFile(cwd, path, 128 * 1024).data.toString("utf8"))
          scripts = checks.filter(name => typeof manifest.scripts?.[name] === "string")
        } catch { skipped.push(path); continue }
      }
      files.push(path)
    }
    return { files, scripts, skipped }
  }

  async function multi(selected: string[] | undefined, ctx: Context, renames: boolean, visit: (state: State, end: number) => object) {
    const end = Date.now() + 12_000
    const found = selected ? undefined : await discover(root, end)
    const skipped: Failure[] = found?.skipped ?? [], repos = []
    for (const item of selected ?? found!.repos) {
      ctx.signal?.throwIfAborted()
      const repo = typeof item === "string" ? item : item.repo
      try {
        const checkout = typeof item === "string" ? await inspect(root, item, end) : item
        repos.push(await visit(await status(checkout, renames), end))
      } catch (e) { skipped.push({ repo, reason: reason(e) }) }
    }
    return { repos, skipped, truncated: found?.truncated ?? false }
  }

  function tool(name: string, description: string, properties: Record<string, object>, required: string[],
    execute: (input: Record<string, unknown>, ctx: Context) => Promise<object>) {
    return {
      name, description, options: { codemode: false, permission: name },
      input: { type: "object", additionalProperties: false, properties, required },
      async execute(input: unknown, ctx: Context) {
        if (!input || typeof input !== "object" || Array.isArray(input)
          || Object.keys(input).some(k => !Object.hasOwn(properties, k))) invalid()
        const output = await execute(input as Record<string, unknown>, ctx)
        ctx.signal?.throwIfAborted()
        return { content: JSON.stringify(output) }
      },
    }
  }

  return [
    tool("harness_repos", "Discover workspace checkouts and linked worktrees. Optional inventory: live file hints and check script names for selected repos.",
      { inventory: paths }, [], async ({ inventory: selected }, ctx) => {
      list(selected, repoPath)
      await permit(assert, ctx, "harness_repos", root)
      const found = await discover(root, Date.now() + 3000)
      const details = []
      for (const repo of selected ?? []) {
        const checkout = found.repos.find(r => r.repo === repo)
        details.push(checkout ? { repo, ...await inventory(checkout.cwd, ctx) } : { repo, unknown: "not discovered" })
      }
      return { ...found, repos: found.repos.map(r => r.repo), inventory: selected ? details : undefined }
    }),
    tool("harness_status", "Git counts for all or selected checkouts; paths optional.", { repos: paths, paths: bool }, [],
      async ({ repos, paths }, ctx) => {
        list(repos, repoPath)
        if (paths !== undefined && typeof paths !== "boolean") invalid()
        await permit(assert, ctx, "harness_status", root)
        return multi(repos, ctx, true, state => summary(state, !!paths))
      }),
    tool("harness_diff", "Summarize changes; opt into patch text and pass next as cursor for more.", {
      repo: { type: "string" }, mode: { type: "string", enum: modes, default: "combined" },
      paths: { ...paths, description: "Repo-relative files or directories." }, patch: bool, cursor: { type: "string" },
    }, ["repo"], async ({ repo, mode = "combined", paths, patch, cursor }, ctx) => {
      repoPath(repo)
      list(paths, filePath)
      if (typeof mode !== "string" || !modes.includes(mode) || patch !== undefined && typeof patch !== "boolean"
        || cursor !== undefined && (!patch || typeof cursor !== "string" || !/^[1-9]\d{0,7}\.[a-f0-9]{64}$/.test(cursor))) invalid()
      await permit(assert, ctx, "harness_diff", `${mode} ${join(root, repo)}`)
      const end = Date.now() + 12_000
      let state: State
      try {
        const checkout = await inspect(root, repo, end)
        for (const path of paths ?? []) checkParents(checkout.cwd, path)
        state = await status(checkout)
      } catch (e) { return { repo, skipped: reason(e) } }
      try {
        return await diff(state, { mode, paths, patch, cursor }, end, key, assert, ctx, directory, project)
      } catch (e) {
        if (e instanceof Skip) return { repo, skipped: reason(e) }
        throw e
      }
    }),
    tool("harness_changes", "Capture an in-memory baseline or compare its id across sessions.", {
      action: { type: "string", enum: ["capture", "compare"] }, repos: paths, id: { type: "string" },
    }, ["action"], async ({ action, repos, id }, ctx) => {
      list(repos, repoPath)
      if (action !== "capture" && action !== "compare" || action === "capture" && id !== undefined
        || action === "compare" && (repos !== undefined || id !== undefined && (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)))) invalid()
      await permit(assert, ctx, "harness_changes", `${action} ${root}`)
      if (stopped?.aborted) return { unknown: "plugin reloaded", note }
      for (const [token, saved] of baselines) if (saved.expires <= Date.now()) baselines.delete(token)
      const baseline = typeof id === "string" ? baselines.get(id) : undefined
      if (action === "compare" && !baseline) return { unknown: "missing, expired or evicted baseline", note }
      const budget = { files: 1024, bytes: 8 * 1024 * 1024 }
      const captured = new Map<string, Snapshot>()
      const result = await multi(baseline ? [...baseline.repos.keys()] : repos, ctx, false, (state, end) => {
        const current = snapshot(state, key, end, budget)
        const { repo } = state.info
        captured.set(repo, current)
        return compare(state, current, baseline?.repos.get(repo))
      })
      if (stopped?.aborted) return { unknown: "plugin reloaded", note }
      if (baseline) return { ...result, skipped: [...baseline.skipped, ...result.skipped],
        truncated: result.truncated || baseline.truncated, note }
      const token = randomBytes(24).toString("hex"), expires = Date.now() + ttl
      if (baselines.size >= 16) baselines.delete(baselines.keys().next().value!)
      baselines.set(token, { expires, repos: captured, skipped: result.skipped, truncated: result.truncated })
      return { ...result, id: token, expires, note }
    }),
  ]
}
