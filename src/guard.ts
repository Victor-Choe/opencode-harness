import { createHmac, randomBytes } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import { isAbsolute, relative } from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import { Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"

type Before = ToolHooks["execute.before"]
type After = ToolHooks["execute.after"]
type Session = { agent: string; child: boolean; since: number; held: number; riskShown: boolean }
type Failure = { session: Session; signature: string; settled: number; still: number; total: number }

const edits = new Set(["edit", "write", "patch"])
const covered = new Set(["shell", "read", "glob", "grep", ...edits])
const children = new Set(["orchestrator", "scout", "qa", "reviewer", "worker-lite", "worker", "worker-hard"])
const warn = "GUARD: Repeated failure. Change approach before rerunning."
const risk = "RISK: Reproduce the narrowest failing case before repeating the costly command, then run the full required check."
const leadStop = "GUARD: Stop this approach. Make no further attempts at it. Tell the user what failed and show the evidence."
const stop = 'GUARD: Stop this approach. Make no further attempts at it. Return RESULT with the evidence and "GUARD: repeated failure". The parent decides on escalation. Missing permissions or external prerequisites are BLOCKED, not an escalation.'

export function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  map.set(key, value)
  if (map.size > 256) map.delete(map.keys().next().value!)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// MCP permissions match the tool name, not the path supplied to the server.
export function checkNavigation(workspace: string, event: Before) {
  const ast = event.tool === "astgrep_find_code"
  if (!ast && (!event.tool.startsWith("codenav_lsp_") || event.tool === "codenav_lsp_workspace_symbols")) return
  const input = record(event.input) ? event.input : {}
  const path = ast ? input.project_folder : input.file_path
  const invalid = new ToolError({ message: "Use an absolute source path inside the workspace (no hidden paths or symlinks)." })
  if (typeof path !== "string" || !isAbsolute(path)) throw invalid
  try {
    const local = relative(workspace, path)
    if (!local || local.split("/").some(p => p.startsWith(".") || p === "node_modules") ||
        realpathSync(path) !== path || (ast ? !statSync(path).isDirectory() : !statSync(path).isFile())) throw invalid
  } catch {
    throw invalid
  }
  if (ast) {
    if (!["typescript", "tsx", "javascript", "jsx", "python", "go"].includes(String(input.language)))
      throw new ToolError({ message: "Specify language: typescript, tsx, javascript, jsx, python or go." })
    const n = input.max_results
    event.input = { ...input, max_results: typeof n === "number" && Number.isInteger(n) && n > 0 ? Math.min(n, 50) : 20 }
  } else if (!/\.(?:[cm]?[jt]sx?|pyi?|go)$/.test(path) || path.includes(".env")) throw invalid
}

function normalize(text: string) {
  return stripVTControlCharacters(text)
    .replace(/\b(?:\d{4}-\d\d-\d\d[T ])?(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/g, "<time>")
    .replace(/\b\d+(?:\.\d+)?[ \t]*(?:ns|[µμu]s|ms|s|secs?|seconds?|minutes?|mins?|hours?)\b/g, "<duration>")
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[\da-f]+\b/gi, "<address>")
    .replace(/(\/tmp\/(?:opencode\/)?[\w.-]*[.-])(?!\d+\b)[\da-z]{6,12}\b/gi, "$1<tmp>")
    .replace(/(\/tool-output\/tool_)[\da-z]+\b/gi, "$1<tmp>")
}

function excluded(value: unknown) {
  if (!record(value)) return false
  return !!(value.interrupted || value.aborted || value.timeout || value.killed || value.signal)
    || [value._tag, value.name, value.type, value.code, value.status].some(part =>
      typeof part === "string"
      && /^(?:permission\.|provider|AI\.Error|(?:session\.)?(?:abort|interrupt)|timeout|ETIMEDOUT|running|killed|signal)/i.test(part))
}

// Core unwraps a nested error in preference to the outer Tool.Error message.
function errorText({ message, error }: ToolError) {
  const inner = record(error) ? error.message : error
  return typeof inner === "string" && !message.includes(inner) ? `${message}\n${inner}` : message
}

// Recognize command positions, not arguments like "npm test grep". This is not a shell parser.
const comparison = /(?:^|[;&|\n])[ \t]*(?:(?:env|command|\w+=\S+)[ \t]+)*(?:[^\s;&|]*\/)?(?:grep|rg|diff|cmp|git[ \t]+(?:grep|diff))(?=$|[\s;&|<>])/

// undefined: not a signal; null: success; otherwise the failure to fingerprint.
function outcome(event: After) {
  if (event.status === "error") {
    const { error } = event
    if (excluded(error) || excluded(error.metadata) || excluded(error.error)) return
    const text = normalize(errorText(error))
    if (!text.trim() || /^(?:Command interrupted by the user before it started|(?:The |This )?operation was aborted|aborted|interrupted)\.?$/i.test(text.trim())) return
    return ["error", text]
  }
  if (event.status !== "completed") return
  const { metadata, output, content } = event.result
  if (excluded(metadata)) return
  if (event.tool !== "shell") return null
  if (metadata?.status !== "completed" || !Number.isSafeInteger(metadata.exit)) return
  if (metadata.exit === 0) return null
  if (!record(event.input) || typeof event.input.command !== "string") return
  // Structured output excludes the host's synthetic "(no output)" and exit notice.
  const text = normalize(record(output) && typeof output.output === "string" ? output.output
    : typeof content === "string" ? content
    : content?.filter(part => part.type === "text").map(part => part.text).join("\n")
      ?? (typeof output === "string" ? output : ""))
  if (metadata.exit === 1 && (comparison.test(event.input.command)
    || /^(?:\(no output\))?\s*(?:Exit code: 1)?$/.test(text.trim()))) return
  return [metadata.exit, text]
}

export function append(event: After, note: string) {
  if (event.status === "error") {
    event.error = new ToolError({ message: `${errorText(event.error)}\n\n${note}`, metadata: event.error.metadata })
  } else {
    const { content, output } = event.result
    const next = typeof content === "string" ? `${content}\n\n${note}`
      : content?.length ? [...content, { type: "text" as const, text: note }]
      : `${typeof output === "string" ? output : JSON.stringify(output) ?? ""}\n\n${note}`
    event.result = { ...event.result, content: next }
  }
}

function advisory<T>(callback: (event: T) => void) {
  return (event: T) => {
    try {
      callback(event)
    } catch {
      // Never fail the host's call, even on malformed or immutable events.
    }
  }
}

export function failureGuard() {
  const secret = randomBytes(32)
  const digest = (...parts: unknown[]) => createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex")
  const sessions = new Map<string, Session>()
  const starts = new Map<string, { order: number; time: number }>()
  const failures = new Map<string, Failure>()
  // Hook order, not wall time: simultaneous starts and settlements can share a millisecond.
  let sequence = 0

  function callID(event: Before | After) {
    return digest(event.sessionID, event.agent, event.messageID, event.id, event.tool, event.codemode)
  }

  function valid(event: Before | After) {
    return typeof event.codemode === "boolean"
      && [event.sessionID, event.agent, event.messageID, event.id, event.tool].every(id => typeof id === "string" && id)
  }

  function observe(session: Session, event: After) {
    if (!covered.has(event.tool)) return 0
    const id = callID(event)
    const start = starts.get(id)
    starts.delete(id)
    if (!start || start.order < session.since) return 0
    const result = outcome(event)
    const { input } = event
    if (result === undefined || !(record(input) || typeof input === "string")) return 0
    // Covered tools take flat inputs. JSON object field order isn't part of the call.
    const key = digest(event.sessionID, event.agent, event.tool,
      typeof input === "string" ? input : Object.keys(input).sort().map(k => [k, input[k]]))
    if (result === null) {
      failures.delete(key)
      if (edits.has(event.tool)) {
        for (const row of failures.values()) if (row.session === session) row.still = 0
      }
      return 0
    }
    const hint = event.tool === "shell" && !event.codemode && !session.riskShown
      && Date.now() - start.time >= 60_000 ? "risk" : 0
    const signature = digest(...result)
    const last = failures.get(key)
    const same = last?.session === session && last.signature === signature
    if (same && start.order < last.settled) return hint
    const still = same ? last.still + 1 : 1
    const total = same ? last.total + 1 : 1
    remember(failures, key, { session, signature, settled: ++sequence, still, total })
    if (still === 3 || (total >= 5 && (total - 5) % 3 === 0)) return 2
    if (still === 2 || total === 3) return 1
    return hint
  }

  return {
    before: advisory((event: Before) => {
      if (!valid(event)) return
      const key = digest(event.sessionID)
      const agent = digest(event.agent)
      let session = sessions.get(key)
      if (session?.agent !== agent) {
        sessions.delete(key)
        if (!covered.has(event.tool)) return
        session = { agent, child: children.has(event.agent), since: ++sequence, held: 0, riskShown: false }
      }
      remember(sessions, key, session)
      if (covered.has(event.tool)) remember(starts, callID(event), { order: ++sequence, time: Date.now() })
    }),

    after: advisory((event: After) => {
      if (!valid(event) || (event.status !== "completed" && event.status !== "error")) return
      const key = digest(event.sessionID)
      const session = sessions.get(key)
      if (!session || session.agent !== digest(event.agent)) return
      remember(sessions, key, session)
      const notice = observe(session, event)
      const level = notice === "risk" ? 0 : notice
      if (event.codemode) {
        session.held = Math.max(session.held, level)
      } else if (level || session.held) {
        const prefix = session.held > level ? "Code Mode: " : ""
        const halt = event.agent === "lead" || event.agent === "solo" ? leadStop : stop
        append(event, prefix + (Math.max(session.held, level) === 2 ? halt : warn))
        session.held = 0
      } else if (notice === "risk") {
        append(event, risk)
        session.riskShown = true
      }
    }),

    prompt: advisory((event: SessionPrompt) => {
      // Prompt admission has no agent field. Use the last tool owner, never prompt text.
      const key = digest(event.sessionID)
      const session = sessions.get(key)
      if (!session) return
      if (!session.child) {
        sessions.delete(key)
        return
      }
      session.since = ++sequence
      session.riskShown = false
      // A child resumes the same task; a held Code Mode notice still awaits delivery.
      remember(sessions, key, session)
      for (const row of failures.values()) {
        if (row.session !== session) continue
        row.still = Math.min(row.still, 1)
        row.total = 1
      }
    }),
  }
}
