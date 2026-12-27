import type { SessionContext } from "@opencode/plugin/promise/session"

const lookups = new Set(["read", "grep", "glob"])
const reference = "[Harness: identical visible output. Reuse the last full result for this tool and these arguments.]"
const redirect = "PROGRESS: Two lookup rounds returned no new evidence. Use the existing results or target a specific gap. Keep required checks."

export function incrementalContext() {
  let requests = 0, references = 0, removed = 0, redirects = 0

  function context(event: SessionContext) {
    // Index only evidence still visible in this request. Never short-circuit a
    // tool or carry text into another session, fork or compaction window.
    const evidence = new Map<string, string>()
    const calls = new Map<string, { name: string; key: string }>()
    let repeats = 0, count = 0, saved = 0, hints = 0
    let repeatOnly = false
    const messages = event.messages.map(message => {
      if (message.role === "user") {
        evidence.clear()
        calls.clear()
        repeats = 0
        return message
      }
      if (message.role === "assistant") {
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
        // Compare the exact delivered text, not timestamps or exit status.
        if (evidence.get(key) !== value) {
          repeatOnly = false
          evidence.set(key, value)
          return part
        }
        if (value.length < 512) return part
        changed = true
        count++
        saved += value.length - reference.length
        return { ...part, result: { ...part.result, value: reference } }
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
      }
      return changed ? { ...message, content } : message
    })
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

  return { context, report }
}
