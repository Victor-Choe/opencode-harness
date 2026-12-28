import { createHmac, randomBytes } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import { permit } from "./git.js"
import { fingerprint } from "./git-tools.js"
import { append, remember } from "./guard.js"
import { lessonHints } from "./lessons.js"
import { validID } from "./outcomes.js"
import { validation } from "./runtime.js"

type Before = ToolHooks["execute.before"]
type After = ToolHooks["execute.after"]
type Session = { id: string; phase?: string; notices: Map<string, string>; links: Set<string>
  parent?: number; generation: number; since?: number }
type Check = { owner: Session; family?: number; repo: string; kind: string; exit: number; stamp?: string; serial: number; stale?: boolean }
type Start = { session: Session; family?: Session; repo?: string; stamp?: string; serial: number; stale?: boolean }
const edits = new Set(["edit", "write", "patch", "apply_patch"])
const lookups = new Set(["read", "grep", "glob", "harness_status", "harness_diff", "harness_changes", "harness_repos"])

// Only top-level delegation fields. Never scan prose, quote blocks or code
// for session IDs, or salvage a valid-looking prefix of a malformed list.
export function sources(text: string, self: string) {
  const ids = new Set<string>()
  let fence = ""
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      if (line.trim() === fence) fence = ""
      continue
    }
    const code = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (code) { fence = code[1]!; continue }
    if (!line.startsWith("- OUTCOME_TASK:")) continue
    for (const id of line.slice("- OUTCOME_TASK:".length).trim().split(/\s*,\s*|\s+/)) {
      if (!validID(id) || id === self || ids.size >= 32) return []
      ids.add(id)
    }
  }
  return [...ids]
}

// Resolve only the checkout actually targeted by this call. Never keep a path
// for later inspection on behalf of a different agent.
export function editPaths(event: Before | After) {
  const input = (event.input ?? {}) as Record<string, unknown>
  if (event.tool === "patch" || event.tool === "apply_patch") {
    const patch = typeof event.input === "string" ? event.input : input.patchText ?? input.patch
    return typeof patch === "string"
      ? [...patch.matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm)].map(m => m[1]!) : []
  }
  const file = input.path ?? input.filePath
  return typeof file === "string" ? [file] : []
}

function target(event: Before | After, directory: string) {
  const input = (event.input ?? {}) as Record<string, unknown>
  if (event.tool === "shell") return input.workdir === undefined ? directory : input.workdir
  if (event.tool.startsWith("harness_")) {
    const repos = input.repos ?? input.inventory
    return input.repo ?? (Array.isArray(repos) && repos.length === 1 ? repos[0] : undefined)
  }
  if (event.tool === "patch" || event.tool === "apply_patch") {
    const paths = editPaths(event)
    return paths.length === 1 ? paths[0] : undefined
  }
  return input.path ?? input.filePath
}

function checkout(root: string, directory: string, event: Before | After) {
  const path = target(event, directory)
  if (edits.has(event.tool) && !path) return
  if (path !== undefined && typeof path !== "string") return
  let cwd = resolve(event.tool.startsWith("harness_") ? root : directory, path ?? ".")
  const local = relative(root, cwd)
  if (local.startsWith("..") || local.split("/").length > 64) return
  if (!lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    if (event.tool === "shell" || cwd === root) return
    cwd = dirname(cwd)
  }
  if (realpathSync(cwd) !== cwd) return
  for (;;) {
    if (lstatSync(join(cwd, ".git"), { throwIfNoEntry: false })) return relative(root, cwd) || "."
    if (cwd === root) return null // resolved, but outside every checkout
    cwd = dirname(cwd)
  }
}

export function workingContext(ctx: Plugin.Context, root: string, stop: AbortSignal, lookup: Parameters<typeof lessonHints>[0]) {
  const hints = lessonHints(lookup)
  root = resolve(root)
  const key = randomBytes(32)
  const digest = (...parts: unknown[]) => createHmac("sha256", key).update(JSON.stringify(parts)).digest("hex")
  const call = (e: Before | After) => digest(e.sessionID, e.messageID, e.id, e.tool, e.input)
  const sessions = new Map<string, Session>()
  const starts = new Map<string, Start>()
  const checks = new Map<string, Check>()
  let serial = 0, generation = 0

  function session(id: string): Session {
    const name = digest(id)
    let row = sessions.get(name)
    if (!row) {
      row = { id: name, links: new Set(), notices: new Map(), generation: ++generation }
    }
    remember(sessions, name, row)
    return row
  }

  function prompt(id: string, text = "") {
    sessions.delete(digest(id))
    const row = session(id)
    row.since = Date.now()
    if (typeof text === "string") for (const source of sources(text, id)) row.links.add(digest(source))
  }

  // One generation per parent prompt. Pin a child to that generation;
  // a late completion cannot publish into the next task.
  async function family(e: Before | After, row: Session) {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(500)])
    const expired = new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined)))
    const get = (sessionID: string) => Promise.race([ctx.session.get({ sessionID }, { signal }), expired])
    const epoch = generation
    try {
      const self = await get(e.sessionID)
      if (signal.aborted || !self || self.id !== e.sessionID || self.fork) return
      if (self.parentID === undefined) return row
      if (typeof self.parentID !== "string" || !self.parentID || self.parentID === self.id) return
      const parent = await get(self.parentID)
      if (signal.aborted || !parent || parent.id !== self.parentID || parent.fork) return
      const group = session(parent.id)
      if (group.since && (group.generation > epoch ||
        !(self.time?.created >= group.since || row.since && row.generation > group.generation))) return
      row.parent ??= group.generation
      if (row.parent === group.generation) return group
    } catch { /* no inferred relationship */ }
  }

  async function locate(e: Before | After) {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(500)])
    try {
      // Optional observation must not hold the actual shell command open.
      await Promise.race([
        permit(ctx.permission.assert, e, "harness_changes", `capture ${root}`),
        new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())),
      ])
      if (signal.aborted) return {}
      const repo = checkout(root, ctx.location.directory, e)
      if (repo === null && edits.has(e.tool)) {
        const file = target(e, ctx.location.directory)
        if (typeof file !== "string") return {}
        const path = resolve(ctx.location.directory, file)
        if (relative(root, path).startsWith(".agent/plans/")) {
          const stat = lstatSync(path, { throwIfNoEntry: false })
          if (stat && (!stat.isFile() || stat.nlink !== 1)) return {}
          return { outside: true, plan: true }
        }
      }
      if (!repo) return { outside: repo === null }
      return { id: digest(repo), repo }
    } catch { return {} }
  }

  function sample(repo: string) {
    return fingerprint(root, repo, key, Date.now() + 750).catch(() => undefined)
  }

  async function before(e: Before) {
    if (stop.aborted || e.codemode || !e.id || e.tool !== "shell") return
    const kind = validation(e.input)?.kind
    const row = session(e.sessionID)
    const start: Start = { session: row, serial: ++serial }
    remember(starts, call(e), start)
    const group = kind ? family(e, row) : undefined
    const { id, repo } = await locate(e)
    start.repo = id
    if (repo) start.stamp = await sample(repo)
    start.family = await group
  }

  function visible(check: Check, row: Session, group?: Session) {
    if (check.owner === row) return true
    if (!group || !check.family || sessions.get(check.owner.id) !== check.owner) return false
    if (check.owner === group || check.family === row.generation) return true
    return check.family === group.generation && row.links.has(check.owner.id)
  }

  function invalidate(id?: string) {
    for (const entry of [...checks.values(), ...starts.values()])
      if (!id || !entry.repo || entry.repo === id) entry.stale = true
  }

  async function after(e: After) {
    if (e.codemode || !e.id || stop.aborted) return
    const shell = e.tool === "shell", edit = edits.has(e.tool), lookup = lookups.has(e.tool)
    if (!shell && !edit && !lookup && e.tool !== "subagent") return
    const token = shell ? call(e) : ""
    const start = shell ? starts.get(token) : undefined
    if (e.status !== "completed") {
      if (start) starts.delete(token)
      return
    }
    const row = session(e.sessionID)
    if (start && start.session !== row) { starts.delete(token); return }
    const activity = shell ? validation(e.input) : undefined
    const kind = activity?.kind
    const meta = e.result.metadata
    const exit = meta?.status === "completed" && !meta.aborted && !meta.interrupted && !meta.killed && !meta.signal
      && typeof meta.exit === "number" && Number.isSafeInteger(meta.exit)
      ? meta.exit : undefined
    // Shells and edits need a target even without shared evidence. Resolve
    // that first so workspace-only calls don't query the session family.
    const location = shell || edit ? await locate(e) : undefined
    const shared = [...checks.values()].some(c => (!location || location.id === c.repo) &&
      c.owner !== row && c.family && sessions.get(c.owner.id) === c.owner)
    const familyAtStart = shared || kind ? await family(e, row) : undefined
    const observe = !location && [...checks.values()].some(c => visible(c, row, familyAtStart))
    const { id, repo, outside, plan } = location ?? (observe ? await locate(e) : {})
    // Explicit edits invalidate the checkout regardless of its fingerprint.
    const stamp = repo && !edit ? await sample(repo) : undefined
    const changed = edit || !!(start?.stamp && start.repo === id && stamp && stamp !== start.stamp)
    if (changed && !outside) invalidate(id)
    if (start && !starts.delete(token)) start.stamp = undefined
    if (stop.aborted || row !== sessions.get(row.id)) return
    const group = familyAtStart && sessions.get(familyAtStart.id) === familyAtStart ? familyAtStart : undefined
    const notes: string[] = []
    const phase = kind ? "VERIFY" : changed ? "CHANGE" : activity ? "mixed" : lookup ? "EXPLORE" : undefined
    if (phase && phase !== row.phase) {
      row.phase = phase
      notes.push(phase === "mixed" ? "VERIFY: No check exit recorded. Use workdir and standalone checks or checks joined only by &&."
        : phase === "VERIFY" ? "VERIFY: Compare exit and output with the requirements; keep independent review."
        : phase === "CHANGE" ? "CHANGE: Review the diff and validate affected behavior."
        : "EXPLORE: Narrow the next lookup to a specific unresolved question.")
    }
    // Store only the executing session's own result. Reading another
    // session's evidence never republishes it to the reader's children.
    if (id && start && start.repo === id && kind && exit !== undefined) {
      const { workdir, command } = e.input as Record<string, unknown>
      const key = digest(row.generation, id, kind, workdir ?? ctx.location.directory, command)
      if ((checks.get(key)?.serial ?? 0) < start.serial)
        remember(checks, key, { owner: row, family: group && start.family === group ? group.generation : undefined,
          repo: id, kind, exit, stamp: start.stamp && stamp ? start.stamp : undefined, serial: start.serial, stale: start.stale })
    }
    const ledger = [...checks.values()].filter(c => c.repo === id && visible(c, row, group))
    const observed = []
    for (const check of ledger) {
      if (stamp && check.stamp && stamp !== check.stamp) check.stale = true
      const status = check.stale ? "stale" : !stamp || !check.stamp ? "unknown" : "current"
      observed.push(`#${check.serial} ${check.kind} exit=${check.exit} ${status}`)
    }
    if (kind && exit !== undefined && !ledger.some(c => c.serial === start?.serial)) observed.push(`${kind} exit=${exit} unknown`)
    const notice = observed.length ? `CHECK (target repo, at observation): ${observed.join("; ")}. Confirm scope; rerun stale and required checks. Verify unknown results directly.`
      : changed && !plan ? "CHECK: No current validation observed. Run the affected tests and required checks." : ""
    if (phase !== "mixed" && notice) {
      const scope = id || digest(e.input)
      const signature = digest(notice)
      if (row.notices.get(scope) !== signature) {
        remember(row.notices, scope, signature)
        notes.push(notice)
      }
    }
    const edited = edit && !meta?.aborted && !meta?.interrupted && !meta?.killed && !meta?.signal
      && (meta?.status === undefined || meta.status === "completed") && (meta?.exit === undefined || meta.exit === 0)
    if (!meta?.timeout && (edited || kind === "test" && exit === 0))
      notes.push(...hints(e.agent, e.sessionID, edit ? editPaths(e) : [], shell))
    if (notes.length) append(e, notes.join("\n"))
  }
  return { before, after, prompt }
}
