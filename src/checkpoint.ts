import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync,
  readlinkSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs"
import { dirname, join } from "node:path"
import { checkout, directory, oid, owned, permit, refuse, relativePath, state, type Assert, type Context } from "./git.js"
import { trees, worktreeIdentity } from "./worktree.js"

const name = "harness_checkpoint"
const plans = ".agent/plans"
const actions = ["list", "check", "save", "close"]
const statuses = ["completed", "abandoned"]
const phases = ["planned", "started", "done", "unknown"]
const digest = /^[0-9a-f]{64}$/
const secret = /-----BEGIN .*KEY|:\/\/[^/\s]+@|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|[a-f0-9]{32,}|[a-z0-9+]{48,}/i

export function looksSecret(value: string) {
  if (secret.test(value) || /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/.test(value)) return true
  // Long slash-separated paths aren't by themselves evidence of a base64 key.
  for (const [candidate] of value.matchAll(/[a-z0-9+/]{48,}=*/gi))
    if (/[+=]/.test(candidate) || (/[A-Z]/.test(candidate) && /\d/.test(candidate))) return true
  // A scheme or label can also be prose ("basic tests", "token: refresh handling").
  const token = (s: string) => s.length >= 20 || (s.length >= 6 && /[\d+=/~]|[a-z][A-Z]|[-_].*[-_]/.test(s))
  for (const [, scheme, word] of value.matchAll(/\b(bearer|basic)\s+([\w.~+/-]+=*)/gi)) {
    if (word && (token(word) || (scheme?.toLowerCase() === "basic" && Buffer.from(word, "base64").includes(":"))))
      return true
  }
  for (const [field, separator, word] of value.matchAll(/(?:secret|password|passwd|pwd|token|api[-_ ]?key|authorization|credential)["']?\s*([:=])\s*(\S+)/gi)) {
    if (word && (field === value.trim() || separator === "=" || /^["']|^(?:basic|bearer)$/i.test(word) || token(word))) return true
  }
  return false
}

type Effect = { step: string; status: string }
type Repo = { path: string; branch: string | null; head: string; changes: number; digest: string; main?: string; base?: string }
type Snapshot = {
  version: 1; rev: number; status: string; updated: string; task: string; next: string; effects: Effect[]
  repos: Repo[]; artifacts: { path: string; digest: string }[]; planDigest: string
}

function hash(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex")
}

function text(value: unknown, limit = 200): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
    || looksSecret(value) || /<!-- \/?harness-checkpoint/.test(value))
    refuse("Invalid or secret-looking text", "Use short single lines without credentials")
}

function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k)))
    refuse("Unexpected checkpoint fields", "Supply only the documented inputs")
}

function effects(value: unknown): asserts value is Effect[] {
  if (!Array.isArray(value) || value.length > 32) refuse("Invalid effects", "Supply up to 32 short effects")
  for (const effect of value) {
    fields(effect, ["step", "status"])
    text(effect.step)
    if (!phases.includes(effect.status as string)) refuse("Invalid effect", "Use planned, started, done or unknown")
  }
}

function planName(value: unknown): asserts value is string {
  relativePath(value)
  if (value.includes("/") || !/^.+\.md$/.test(value)) refuse("Invalid plan", "Use an existing .md basename")
}

function paths(values: unknown, plan: string, artifacts = false): asserts values is string[] {
  if (!Array.isArray(values) || values.length > 32 || new Set(values).size !== values.length)
    refuse("Invalid paths", "Supply up to 32 unique workspace-relative paths")
  for (const path of values) {
    text(path, 512)
    relativePath(path)
    if (path.split("/").includes(".git") || (artifacts && (!(path.startsWith(`${plans}/`) || path.startsWith(".review/"))
      || path === `${plans}/${plan}` || path.endsWith(".lock"))))
      refuse("Invalid artifact or repo", "Use checkouts and separate shared artifacts under .agent/plans or .review")
  }
}

function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

function read(path: string, limit = 32 * 1024 * 1024) {
  const stat = owned(path)
  if (stat.size > limit) refuse("File too large", "Inspect it manually")
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!same(stat, fstatSync(fd))) refuse("File changed during inspection", "Check it manually")
    return { stat, data: readFileSync(fd) }
  } finally {
    closeSync(fd)
  }
}

function artifact(root: string, path: string) {
  directory(root, dirname(path))
  return { path, digest: hash(read(join(root, path)).data) }
}

async function capture(root: string, path: string, checking = false) {
  const linked = path.startsWith(trees) ? await worktreeIdentity(root, path) : undefined
  const tree = linked?.tree ?? await checkout(root, path)
  const { raw, paths, summary: { branch, head } } = await state(tree)
  if (branch !== null) text(branch)
  if (!checking && linked && branch !== linked.branch)
    refuse("Worktree branch mismatch", "Inspect the checkout manually")
  const changes = createHash("sha256").update(raw)
  for (const file of paths) {
    if (dirname(file) !== ".") directory(tree.cwd, dirname(file), true)
    const full = join(tree.cwd, file)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    // Hash unstaged and untracked content too, even if the status and path
    // are identical. Never follow a changed symlink into another checkout.
    if (!stat) changes.update("-")
    else if (stat.isSymbolicLink()) changes.update("link:").update(hash(readlinkSync(full, { encoding: "buffer" })))
    else changes.update(`${stat.mode}:`).update(hash(read(full).data))
  }
  const repo: Repo = { path, branch, head, changes: paths.length, digest: changes.digest("hex") }
  if (linked) Object.assign(repo, { main: linked.main, base: linked.base })
  return { repo, paths }
}

const start = "<!-- harness-checkpoint"
const end = "<!-- /harness-checkpoint -->"

function block(snapshot: Snapshot) {
  const json = JSON.stringify(snapshot)
  return `\n${start}:v1 ${hash(json)} -->\n${json}\n${end}\n`
}

// A checksum detects accidental edits, not an authority to trust saved paths.
function validate(snapshot: Snapshot, plan: string) {
  fields(snapshot, ["version", "rev", "status", "updated", "task", "next", "effects", "repos", "artifacts", "planDigest"])
  if (snapshot.version !== 1 || !Number.isSafeInteger(snapshot.rev) || snapshot.rev < 1
    || !["open", ...statuses].includes(snapshot.status) || !digest.test(snapshot.planDigest)
    || new Date(snapshot.updated).toISOString() !== snapshot.updated) throw new Error("Invalid header")
  text(snapshot.task)
  text(snapshot.next)
  effects(snapshot.effects)
  paths(snapshot.artifacts.map(a => a.path), plan, true)
  for (const a of snapshot.artifacts) {
    fields(a, ["path", "digest"])
    if (!digest.test(a.digest)) throw new Error("Invalid artifact")
  }
  const repos = snapshot.repos.map(r => r.path)
  paths(repos, plan)
  for (const r of snapshot.repos) {
    fields(r, ["path", "branch", "head", "changes", "digest", "main", "base"])
    if (r.branch !== null) text(r.branch)
    if (!oid.test(r.head) || !digest.test(r.digest) || !Number.isSafeInteger(r.changes) || r.changes < 0
      || (r.path.startsWith(trees) ? !r.main || !repos.includes(r.main) || !r.base || !oid.test(r.base)
        : r.main !== undefined || r.base !== undefined)) throw new Error("Invalid checkout")
  }
}

function load(root: string, plan: string) {
  const file = join(directory(root, plans), plan)
  const { data, stat } = read(file, 2 * 1024 * 1024)
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data)
  const index = source.indexOf(start)
  let snapshot: Snapshot | undefined
  let outside = source
  if (index !== -1 || source.includes("<!-- /harness-checkpoint")) {
    try {
      const from = source.indexOf("\n", index) + 1
      snapshot = JSON.parse(source.slice(from, source.indexOf("\n", from))) as Snapshot
      validate(snapshot, plan)
      const saved = block(snapshot)
      if (index < 1 || !source.startsWith(saved, index - 1)) throw new Error("Invalid checksum")
      outside = source.slice(0, index - 1) + source.slice(index - 1 + saved.length)
      if (/<!-- \/?harness-checkpoint/.test(outside)) throw new Error("Duplicate block")
    } catch {
      refuse("Damaged or duplicate checkpoint", "Review the plan and restore its original block manually")
    }
  }
  return { file, stat, source, outside, snapshot }
}

type Plan = ReturnType<typeof load>

async function replace(root: string, plan: string, old: Plan, build: () => Promise<Snapshot>, ctx: Context) {
  // The exclusive lock doubles as the same-directory temporary file. There
  // is never an unlocked interval between replacing the plan and cleanup.
  const lock = old.file + ".lock"
  let fd: number
  directory(root, plans)
  try {
    fd = openSync(lock, "wx", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      refuse(`Locked: ${plan}.lock`, "Verify no writer is active and inspect the lock for recovery before manual removal")
    throw error
  }
  const mine = fstatSync(fd)
  let replaced = false
  try {
    const snapshot = await build()
    validate(snapshot, plan)
    const next = old.snapshot ? old.source.replace(block(old.snapshot), () => block(snapshot)) : old.source + block(snapshot)
    if (Buffer.byteLength(next) > 2 * 1024 * 1024) refuse("Plan too large", "Keep the plan under 2 MiB")
    writeFileSync(fd, next)
    fsyncSync(fd)
    const latest = load(root, plan)
    if (!same(old.stat, latest.stat) || old.source !== latest.source || !same(mine, owned(lock)))
      refuse("Plan or lock changed during save", "Check the current plan and revision")
    ctx.signal?.throwIfAborted()
    renameSync(lock, old.file)
    replaced = true
    try {
      const dir = openSync(dirname(old.file), "r")
      try { fsyncSync(dir) } finally { closeSync(dir) }
    } catch {
      refuse("Plan replaced but directory sync failed", "Check the saved revision before any further write")
    }
    return { plan, rev: snapshot.rev, status: snapshot.status, updated: snapshot.updated }
  } finally {
    closeSync(fd)
    if (!replaced && same(mine, owned(lock))) unlinkSync(lock)
  }
}

async function check(root: string, plan: string, outside: string, snapshot: Snapshot) {
  const { rev, updated, status, task, next, effects } = snapshot
  const artifacts = snapshot.artifacts.map(({ path, digest }) => {
    try { return { path, changed: artifact(root, path).digest !== digest } }
    catch { return { path, error: "Missing or unsafe artifact; inspect manually" } }
  })
  const repos: object[] = [], worktrees: object[] = []
  for (const saved of snapshot.repos) {
    const group = saved.main ? worktrees : repos
    try {
      const { repo, paths } = await capture(root, saved.path, true)
      group.push({ saved, current: repo, paths, branchChanged: saved.branch !== repo.branch, headChanged: saved.head !== repo.head,
        changesChanged: saved.digest !== repo.digest,
        ...saved.main && { identityChanged: saved.main !== repo.main || saved.base !== repo.base || saved.branch !== repo.branch } })
    } catch {
      group.push({ saved, error: "Missing, unsafe or changed checkout; inspect manually" })
    }
  }
  return { plan, rev, updated, status, task, next,
    shared: { note: "Shared root artifacts are not isolated by worktrees.", planChanged: hash(outside) !== snapshot.planDigest, artifacts },
    repos, worktrees, unfinished: effects.filter(e => e.status !== "done"),
    instruction: "Check drift before resuming. For unfinished effects verify the outcome, do not rerun." }
}

export function checkpointTool(root: string, assert: Assert) {
  return {
    name, description: "List, check, save or close a checkpoint in an existing plan. Check never resumes.",
    options: { codemode: false, permission: name },
    input: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: actions },
        plan: { type: "string", description: "Existing .agent/plans basename with .md; omit for list." },
        rev: { type: "integer", minimum: 0, description: "Current revision for save/close; 0 for first save." },
        status: { type: "string", enum: statuses, description: "Required for close." },
        task: { type: "string", maxLength: 200, description: "Required for save." },
        next: { type: "string", maxLength: 200, description: "Next step; required for save." },
        effects: { type: "array", items: { type: "object", required: ["step", "status"], additionalProperties: false,
          properties: { step: { type: "string", maxLength: 200 }, status: { type: "string", enum: phases } } } },
        repos: { type: "array", items: { type: "string" }, description: "Workspace-relative checkout paths, including managed worktrees." },
        artifacts: { type: "array", items: { type: "string" }, description: "Shared files under .agent/plans or .review." },
      },
    },
    async execute(input: unknown, ctx: Context) {
      fields(input, ["action", "plan", "rev", "status", "task", "next", "effects", "repos", "artifacts"])
      const { action, plan, rev, status, task, next } = input
      if (typeof action !== "string" || !actions.includes(action)) refuse("Invalid action", "Use list, check, save or close")
      if (action === "list") {
        await permit(assert, ctx, name, `list ${join(root, plans)}`)
        const open = [], damaged = []
        let closed = 0
        for (const plan of readdirSync(directory(root, plans)).filter(file => file.endsWith(".md")).sort()) {
          try {
            planName(plan)
            const snapshot = load(root, plan).snapshot
            if (snapshot?.status === "open") {
              const { rev, status, updated, task } = snapshot
              open.push({ plan, rev, status, updated, task })
            } else if (snapshot) closed++
          } catch { damaged.push({ plan, error: "Unsafe or damaged plan" }) }
        }
        return { content: JSON.stringify({ open, damaged, closed }) }
      }
      planName(plan)
      await permit(assert, ctx, name, `${action} ${join(root, plans, plan)}`)
      const old = load(root, plan)
      const saved = old.snapshot
      if (action === "check") {
        if (!saved) refuse("No checkpoint", "Read the existing plan; first save uses rev 0")
        return { content: JSON.stringify(await check(root, plan, old.outside, saved)) }
      }
      if (rev !== (saved?.rev ?? 0)) refuse("Stale or missing rev", "Check the current checkpoint before writing")
      if (saved && saved.status !== "open") refuse("Closed checkpoint", "Inspect the final plan manually")
      const update = { rev: rev + 1, updated: new Date().toISOString() }
      if (action === "close") {
        if (!saved || typeof status !== "string" || !statuses.includes(status))
          refuse("Invalid close", "Use completed or abandoned on an existing checkpoint")
        return { content: JSON.stringify(await replace(root, plan, old, async () => ({ ...saved, ...update, status }), ctx)) }
      }
      text(task)
      text(next)
      const { effects: steps = saved?.effects ?? [], repos = saved?.repos.map(r => r.path) ?? [],
        artifacts = saved?.artifacts.map(a => a.path) ?? [] } = input
      effects(steps)
      paths(repos, plan)
      paths(artifacts, plan, true)
      const result = await replace(root, plan, old, async () => {
        const captured: Repo[] = []
        const pending = new Set(repos)
        for (const path of pending) {
          const { repo } = await capture(root, path)
          captured.push(repo)
          if (repo.main) pending.add(repo.main)
        }
        return { version: 1, ...update, status: "open", task, next, effects: steps, repos: captured,
          artifacts: artifacts.map(path => artifact(root, path)), planDigest: hash(old.outside) }
      }, ctx)
      return { content: JSON.stringify(result) }
    },
  }
}
