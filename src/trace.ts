import { relative, resolve } from "node:path"
import type { OpenCodeEvent } from "@opencode/client"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import { looksSecret } from "./checkpoint.js"
import { editPaths, sources } from "./evidence.js"
import { remember } from "./guard.js"
import { hash, isWorker } from "./metrics.js"
import { hasSecret, sensitive } from "./patch.js"
import { resultText } from "./progress.js"
import { validation } from "./runtime.js"

const kinds = ["task", "result", "review", "rework", "read", "repeat", "edit", "search", "check"] as const
type Kind = typeof kinds[number]
export type TraceEvent = { kind: Kind; detail: string }
const limit = 24

// Exclude a whole field rather than guessing where a secret or identifier ends.
// This is a conservative filter for internal engineering notes, not a PII classifier.
export function safeField(value: string) {
  if (!value || value.length > 240 || value !== value.normalize("NFKC")
    || /[\p{C}\p{Zl}\p{Zp}@\\`<>{}$;=&~]|(?:^|[^\w.-])\/|\.\.\//u.test(value)
    || /(?:\d[ ().+-]*){7}|\b\d{1,3}(?:\.\d{1,3}){3}\b|[a-z0-9_-]{28,}/i.test(value)
    || /ses_|msg_|password|passwd|\bpwd\b|secret|credential|token|cookie|bearer|authorization|\bbasic\s|(?:api|private|access|auth)[ _-]?(?:key|code)|\bkey\s*:|\.env\b|\.ssh\b|ssh-|비밀|비번|인증키|인증번호/i.test(value)
    || /e[-_ ]?mail|phone|address|user[ _-]?(?:name|id)|full[ _-]?name|\bname\s*:|\bssn\b|customer|patient|주소|연락처|전화|이메일|주민|실명|성명|이름|고객/i.test(value)
    || looksSecret(value) || hasSecret(value, "")) return false
  for (const [word] of value.matchAll(/[a-zA-Z0-9+/]{40,}/g)) {
    if (/[A-Z]/.test(word) && /[a-z]/.test(word) && /\d/.test(word)) return false
  }
  return !value.split(/[\s|,:()'"]+/).some(part => sensitive(part.replace(/[.!?]+$/, "")))
}

// Rebuild a small allowlisted value even on database reads. Never forward a
// stored JSON blob verbatim, nor allow a broken record to change evidence IDs.
export function decodeTrace(raw: unknown): TraceEvent[] | undefined {
  if (typeof raw !== "string" || raw.length > 16_384) return
  try {
    const items = JSON.parse(raw)
    if (!Array.isArray(items) || !items.length || items.length > limit) return
    const result: TraceEvent[] = []
    for (const item of items) {
      if (!item || !kinds.includes(item.kind) || typeof item.detail !== "string" || !safeField(item.detail)) return
      result.push({ kind: item.kind, detail: item.detail })
    }
    return result
  } catch { return }
}

const fields = {
  task: /^(?:GOAL|WRITE_SCOPE|AC\d+): /,
  rework: /^(?:DELTA|AC\d+): /,
  result: /^(?:AC\d+|RISKS|CHANGED): /,
  review: /^(?:FINDINGS|GAPS|VERDICT): /,
}

function excerpts(kind: keyof typeof fields, text: string) {
  if (text.length > 8192) return []
  const [title, ...lines] = text.trim().split(/\r?\n/)
  const heading = kind === "review" ? "REVIEW_RESULT" : kind.toUpperCase()
  if (!title?.startsWith(`## ${heading} `)) return []
  // A TASK's absolute workdir is a separate column, not part of its goal.
  // Never split arbitrary prose: a discarded label could identify a secret.
  const header = title.slice(heading.length + 4)
  const parts = [kind === "task" ? header.replace(/^([\w.-]+) \| `?\/[^|`\s]*`? \| /, "$1 | ") : header]
  let findings = false
  for (const line of lines) {
    if (/^\s*(?:```|~~~|#)/.test(line)) break
    if (findings && /^ {2}- \S/.test(line)) {
      parts.push(`FINDINGS: ${line.slice(4)}`)
      continue
    }
    findings = kind === "review" && line.trimEnd() === "- FINDINGS:"
    if (findings) continue
    const part = line.replace(/^- /, "")
    if (line.startsWith("- ") && fields[kind].test(part)) parts.push(part)
  }
  return parts.map(part => part.replace(/`([\w./-]+(?::\d+(?::\d+)?|\(\))?)`/g, "$1"))
    .filter(safeField).slice(0, 5).map(detail => ({ kind, detail }))
}

type Buffer = { events: TraceEvent[]; reads: Set<string>; run?: string }
type Step = { message: string; agent: string }

export function trace(workspace: string, directory: string) {
  const buffers = new Map<string, Buffer>()
  const steps = new Map<string, Step>()
  const reviews = new Map<string, { task: string; verified: boolean }>()

  function buffer(key: string) {
    const row = buffers.get(key) ?? { events: [], reads: new Set<string>() }
    remember(buffers, key, row)
    return row
  }
  function add(row: Buffer, items: TraceEvent[]) {
    row.events.push(...items)
    while (row.events.length > limit) {
      // Prefer the brief, decisions and recent actions over early lookups.
      let index = row.events.findIndex(e => e.kind === "search" || e.kind === "read")
      if (index < 0) index = row.events.findIndex(e => e.kind === "edit" || e.kind === "repeat")
      if (index < 0) index = row.events.findIndex(e => e.kind === "check")
      row.events.splice(index < 0 ? 1 : index, 1)
    }
  }

  function prompt(session: string, text: string) {
    const key = hash(session)
    reviews.delete(key)
    if (!text || text.length > 8192) return
    if (text.startsWith("## REVIEW ")) {
      const ids = sources(text, session)
      if (ids.length === 1) remember(reviews, key, { task: hash(ids[0]), verified: false })
      return
    }
    const items = excerpts(text.startsWith("## REWORK ") ? "rework" : "task", text)
    if (items.length && !buffers.get(key)?.run) add(buffer(key), items)
  }

  function observe(event: OpenCodeEvent) {
    if (event.type !== "session.step.started" && event.type !== "session.text.ended") return
    const { sessionID, assistantMessageID } = event.data
    const key = hash(sessionID)
    if (event.type === "session.step.started") {
      const agent = event.data.agent
      steps.delete(key)
      if (isWorker(agent) || agent === "reviewer") remember(steps, key, { agent, message: assistantMessageID })
      return
    }
    const step = steps.get(key)
    if (!step || step.message !== assistantMessageID || !event.data.text) return
    if (step.agent === "reviewer") {
      const link = reviews.get(key)
      if (link?.verified) add(buffer(link.task), excerpts("review", event.data.text))
    } else if (!buffers.get(key)?.run) add(buffer(key), excerpts("result", event.data.text))
  }

  function after(event: ToolHooks["execute.after"]) {
    if (event.status !== "completed" || event.codemode || !(isWorker(event.agent) || event.agent === "solo")) return
    const key = hash(event.sessionID)
    if (event.agent === "solo" && !buffers.get(key)?.run) return
    const row = buffer(key)
    const tool = event.tool
    if (tool === "shell") {
      const kind = validation(event.input)?.kind
      const { metadata } = event.result
      if (!kind || metadata?.status !== "completed" || !Number.isSafeInteger(metadata.exit)) return
      const code = metadata.exit
        ? /\b(?:TS\d{4,5}|EACCES|ENOENT|ETIMEDOUT|ECONNREFUSED|TypeError|SyntaxError|AssertionError)\b/.exec(resultText(event)?.slice(0, 4096) ?? "")?.[0]
        : undefined
      add(row, [{ kind: "check", detail: `${kind} ${metadata.exit}${code ? ` ${code}` : ""}` }])
    } else if (tool === "glob" || tool === "grep") add(row, [{ kind: "search", detail: tool }])
    else if (["read", "edit", "write", "patch", "apply_patch"].includes(tool)) {
      if (tool !== "read") row.reads.clear()
      for (const file of editPaths(event).slice(0, 4)) {
        const path = relative(workspace, resolve(directory, file))
        if (!/^[\w./-]+\.[a-z0-9]{1,8}$/i.test(path) || !safeField(path)) continue
        let kind: Kind = tool === "read" ? "read" : "edit"
        const output = kind === "read" ? resultText(event) : undefined
        if (kind === "read" && typeof output === "string" && output.length >= 512 && output.length <= 65536) {
          const id = hash(JSON.stringify(event.input), output)
          if (row.reads.has(id)) kind = "repeat"
          else if (row.reads.size < 64) row.reads.add(id)
        }
        add(row, [{ kind, detail: path }])
      }
    }
  }

  return {
    prompt, observe, after,
    review(actor: string, task: string) {
      // Both the current single-task brief and an accepted outcome must agree.
      const link = reviews.get(actor)
      if (link?.task === task) link.verified = true
    },
    start(key: string, run: string) {
      remember(buffers, key, { run, events: [], reads: new Set<string>() })
    },
    snapshot(key: string, run?: string) {
      const row = buffers.get(key)
      return row?.run === run ? row?.events : undefined
    },
    finish(key: string) { buffers.delete(key) },
  }
}
