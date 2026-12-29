import type { SessionRequest } from "@opencode/plugin/promise/session"

export const pruneMarker = "\n\n[... tool result middle pruned ...]\n\n"
const defaults = { thresholdChars: 8_192, headChars: 4_096, tailChars: 1_024 }

export type PruneOptions = {
  thresholdChars?: number
  headChars?: number
  tailChars?: number
}

export function codePointLength(text: string) {
  let count = 0
  for (const _char of text) count++
  return count
}

function pruneText(text: string, thresholdChars: number, headChars: number, tailChars: number) {
  const points = Array.from(text)
  if (points.length <= thresholdChars) return
  const value = points.slice(0, headChars).join("")
    + pruneMarker
    + points.slice(Math.max(points.length - tailChars, 0)).join("")
  const after = headChars + codePointLength(pruneMarker) + tailChars
  return { value, before: points.length, after }
}

function pruneBlocks(blocks: unknown[], thresholdChars: number, headChars: number, tailChars: number) {
  type Entry = { block: unknown; record?: Record<string, unknown>; points?: string[] }
  const entries: Entry[] = []
  let total = 0
  for (const block of blocks) {
    const record = typeof block === "object" && block !== null ? block as Record<string, unknown> : undefined
    const points = record?.type === "text" && typeof record.text === "string" ? Array.from(record.text) : undefined
    if (points) total += points.length
    entries.push({ block, record, points })
  }
  if (total <= thresholdChars) return

  const removedStart = headChars
  const removedEnd = total - tailChars
  const pruned: unknown[] = []
  let consumed = 0
  let after = 0
  let markerInserted = false
  for (const { block, record, points } of entries) {
    if (!record || !points) {
      pruned.push(block)
      continue
    }
    const blockStart = consumed
    const blockEnd = blockStart + points.length
    const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart))
    const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart))
    const intersects = blockStart < removedEnd && blockEnd > removedStart
    const marker = intersects && !markerInserted ? pruneMarker : ""
    if (marker) markerInserted = true
    const head = points.slice(0, headEnd)
    const tail = points.slice(tailStart)
    const text = head.join("") + marker + tail.join("")
    after += head.length + tail.length + codePointLength(marker)
    if (text.length > 0) pruned.push({ ...record, text })
    consumed = blockEnd
  }
  if (!markerInserted) throw new Error("prune failed to locate removed span")
  if (after > thresholdChars || after >= total) throw new Error("prune replacement must shrink within threshold")
  return { value: pruned, before: total, after }
}

// Bound oversized tool results for compaction summary requests only. The
// projection keeps rich blocks in order, counts Unicode code points so no
// surrogate pair is split, and leaves the session log untouched.
export function toolResultPruner(options: PruneOptions = {}) {
  const thresholdChars = options.thresholdChars ?? defaults.thresholdChars
  const headChars = options.headChars ?? defaults.headChars
  const tailChars = options.tailChars ?? defaults.tailChars
  if (
    ![thresholdChars, headChars, tailChars].every(Number.isSafeInteger)
    || thresholdChars <= 0
    || headChars < 0
    || tailChars < 0
    || headChars + codePointLength(pruneMarker) + tailChars > thresholdChars
  ) {
    throw new Error("prune limits must be integers with head + marker + tail within the threshold")
  }

  let requests = 0
  let pruned = 0
  let removed = 0

  function apply(event: SessionRequest) {
    let changed = false
    let count = 0
    let saved = 0
    const messages = event.messages.map(message => {
      if (message.role !== "tool" || !message.content.length) return message
      let messageChanged = false
      const content = message.content.map(part => {
        if (part.type !== "tool-result" || !part.result) return part
        const { type, value } = part.result
        if (type === "text" && typeof value === "string") {
          const result = pruneText(value, thresholdChars, headChars, tailChars)
          if (!result) return part
          messageChanged = true
          count++
          saved += result.before - result.after
          return { ...part, result: { ...part.result, type: "text" as const, value: result.value } }
        }
        if (type === "content" && Array.isArray(value)) {
          const result = pruneBlocks(value, thresholdChars, headChars, tailChars)
          if (!result) return part
          messageChanged = true
          count++
          saved += result.before - result.after
          return { ...part, result: { ...part.result, type: "content" as const, value: result.value } as typeof part.result }
        }
        return part
      })
      if (!messageChanged) return message
      changed = true
      return { ...message, content }
    })
    if (!changed) return
    event.messages = messages
    requests++
    pruned += count
    removed += saved
  }

  function report() {
    if (!requests) return ""
    return `\n\n압축 요청 도구 결과 prune · 로드 이후 요청별 누적\n적용 요청 ${requests} · 대체 ${pruned} · 본문 절감 ${removed} 코드 포인트`
  }

  return { apply, report }
}
