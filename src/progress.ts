import type { SessionContext, SessionRequest } from "@opencode/plugin/promise/session"
import { createHmac, randomBytes } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { relative, resolve } from "node:path"
import { Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import { remember } from "./guard.js"

const lookups = new Set(["read", "grep", "glob"])
const reference = "[Harness: identical visible output. Reuse the last full result for this tool and these arguments.]"
const redirect = "PROGRESS: Two lookup rounds returned no new evidence. Use the existing results or target a specific gap. Keep required checks."
const pause = "[Harness: duplicate withheld once after three empty rounds. Change the lookup or verify a specific gap; keep required checks.]"

// A durable boundary, not a cache of old tool output. Bind it to the public
// call ID only (never the body, path, session or arguments). Escape even an
// exact collision in a raw result by writing an outer, zero-length boundary.
const boundary = /\n\[Harness:v1:([a-f0-9]{24}):(\d{1,8})\]$/
const tag = (id: string) => createHmac("sha256", id).update("harness:lookup:v1").digest("hex").slice(0, 24)

// Match the model-visible LF separators, not the host's multipart request
// representation. Never flatten a file or image into the text comparison.
function text(event: ToolHooks["execute.after"]) {
  if (event.codemode || !event.id || !lookups.has(event.tool) || event.status !== "completed") return
  return resultText(event)
}

export function resultText(event: Extract<ToolHooks["execute.after"], { status: "completed" }>) {
  const { content, output } = event.result
  if (typeof content === "string") return content
  if (!content && typeof output === "string") return output
  if (content?.length && content.every(p => p.type === "text")) return content.map(p => p.text).join("\n")
}

// Remove framing independently of pairing, compression and request kind.
// Only primary requests use the returned, request-local body lengths.
function clean(event: SessionRequest) {
  const lengths = new Map<object, number>()
  let cleaned = false
  const messages = event.messages.map(message => {
    if (message.role !== "tool") return message
    let changed = false
    const content = message.content.map(part => {
      if (part.type !== "tool-result" || !part.id || !lookups.has(part.name) || !part.result) return part
      const { type, value } = part.result
      // Also handle replay of stored text parts without joining. Only
      // the last part of an all-text result could have been framed.
      if (type === "content") {
        const last = value.at(-1)
        if (last?.type !== "text" || value.some(p => p.type !== "text")) return part
        const marker = boundary.exec(last.text)
        if (!marker || marker[1] !== tag(part.id)) return part
        cleaned = changed = true
        return { ...part, result: { ...part.result, value: [
          ...value.slice(0, -1), { ...last, text: last.text.slice(0, marker.index) },
        ] } }
      }
      if (type !== "text" || typeof value !== "string") return part
      const marker = boundary.exec(value)
      if (!marker || marker[1] !== tag(part.id) || Number(marker[2]) > marker.index) return part
      const visible = { ...part, result: { ...part.result, value: value.slice(0, marker.index) } }
      lengths.set(visible, marker.index - Number(marker[2]))
      cleaned = changed = true
      return visible
    })
    return changed ? { ...message, content } : message
  })
  if (cleaned) event.messages = messages
  return lengths
}

export function incrementalContext(root?: string, directory?: string) {
  let requests = 0, references = 0, removed = 0, redirects = 0
  const secret = randomBytes(32)
  const digest = (...parts: unknown[]) => createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex")
  const reads = new Map<string, string>()
  const armed = new Map<string, string>()
  const spent = new Map<string, string>()
  const reset = (id: string) => { armed.delete(digest(id)) }

  function before(event: ToolHooks["execute.before"]) {
    const session = digest(event.sessionID)
    const gate = armed.get(session)
    armed.delete(session)
    if (!root || !directory || event.codemode || event.tool !== "read") return
    const path = (event.input as { path?: unknown } | null)?.path
    if (typeof path !== "string") return
    let stamp: string
    try {
      const file = resolve(directory, path)
      if (relative(root, file).startsWith("..") || realpathSync(file) !== file) return
      const s = lstatSync(file, { bigint: true })
      if (!s.isFile()) return
      stamp = digest(session, event.agent, event.input, `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`)
    } catch { return }
    if (gate === stamp && spent.get(session) !== stamp) {
      remember(spent, session, stamp)
      throw new ToolError({ message: "PROGRESS: Paused one identical read. Use the visible result, change the lookup or verify a specific gap. Keep required checks." })
    }
    remember(reads, digest(session, event.id), stamp)
  }

  function after(event: ToolHooks["execute.after"], size?: number) {
    const value = text(event)
    if (size !== undefined && value !== undefined && event.status === "completed") {
      const suffix = value.length > size || boundary.test(value)
        ? `\n[Harness:v1:${tag(event.id)}:${value.length - size}]` : ""
      const { content } = event.result
      // 2.6.7 projects only a single text part as "text". Keep the array
      // shape while making annotated and bare bodies comparable.
      if (content && typeof content !== "string" && (suffix || content.length > 1))
        event.result = { ...event.result, content: [{ ...content[0], type: "text", text: value + suffix }] }
      else if (suffix) event.result = { ...event.result, content: value + suffix }
    }
    if (event.tool !== "read" || event.codemode) return
    const session = digest(event.sessionID)
    const id = digest(session, event.id)
    const stamp = reads.get(id)
    reads.delete(id)
    if (!stamp || event.status !== "completed") return
    // Compaction can retain the call IDs but replace every body with the
    // same placeholder. Only the actual delivered result can arm a pause.
    if (typeof value === "string") remember(reads, digest(session, event.id, value), stamp)
  }

  function context(event: SessionContext) {
    const lengths = clean(event)
    reset(event.sessionID)
    let candidate: string | undefined
    // Only a complete visible streak can arm a one-shot pause. Never carry
    // text into another session, fork or compaction window.
    const evidence = new Map<string, string>()
    const calls = new Map<string, { name: string; key: string }>()
    let repeats = 0, count = 0, saved = 0, hints = 0
    let repeatOnly = false
    const messages = event.messages.map(message => {
      if (message.role === "user") {
        candidate = undefined
        evidence.clear()
        calls.clear()
        repeats = 0
        return message
      }
      if (message.role === "assistant") {
        candidate = undefined
        if (calls.size) repeats = 0
        calls.clear()
        repeatOnly = true
        for (const part of message.content) {
          if (part.type !== "tool-call") continue
          if (!lookups.has(part.name) || part.namespace || part.providerExecuted || !part.input || !part.id) {
            repeats = 0
            repeatOnly = false
            continue
          }
          calls.set(part.id, { name: part.name, key: JSON.stringify([part.name, part.input]) })
        }
        return message
      }
      if (message.role !== "tool" || !message.content.length) return message

      let changed = false
      const content = message.content.map(part => {
        const call = calls.get(part.id)
        calls.delete(part.id)
        if (!call || call.name !== part.name || part.namespace || part.providerExecuted) {
          repeatOnly = false
          return part
        }
        const { key } = call
        const { type, value } = part.result
        if (type !== "text" || typeof value !== "string" || !value.trim()) {
          repeatOnly = false
          evidence.delete(key)
          return part
        }
        const body = value.slice(0, lengths.get(part))
        if (!body.trim() || evidence.get(key) !== body) {
          repeatOnly = false
          evidence.set(key, body)
          return part
        }
        const hold = repeatOnly && repeats === 2 && !calls.size
        if (body.length < 512 && !hold) return part
        changed = true
        count++
        const replacement = hold ? pause : reference
        saved += body.length - replacement.length
        return { ...part, result: { ...part.result, value: replacement + value.slice(body.length) } }
      })
      // Parallel results can arrive in one or several messages. Count the
      // assistant's entire batch once, and only if every lookup was redundant.
      if (!repeatOnly) repeats = 0
      else if (!calls.size && ++repeats === 2) {
        const last = content.at(-1)!
        content[content.length - 1] = { ...last, result: { type: "text", value: `${last.result.value}\n${redirect}` } }
        saved -= redirect.length + 1
        hints++
        changed = true
      } else if (!calls.size && repeats === 3) {
        const last = message.content.at(-1)!
        if (last.name === "read") candidate = digest(digest(event.sessionID), last.id, last.result.value)
      }
      return changed ? { ...message, content } : message
    })
    if (candidate && repeats === 3) {
      const session = digest(event.sessionID)
      const stamp = reads.get(candidate)
      if (stamp) remember(armed, session, stamp)
    }
    if (!count && !hints) return
    event.messages = messages
    requests++
    references += count
    removed += saved
    redirects += hints
  }

  function report() {
    if (!requests) return ""
    return `\n\n증분 탐색 · 로드 이후 요청별 누적\n적용 요청 ${requests} · 참조 대체 ${references} · 본문 증감 ${-removed}자 · 방향 전환 안내 ${redirects}`
  }

  return { context, report, before, text, after, reset, clean }
}
