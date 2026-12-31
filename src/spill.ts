import { createHash, randomBytes } from "node:crypto"
import type { Dirent } from "node:fs"
import { link, lstat, mkdir, readFile, readdir, realpath, rmdir, unlink, utimes, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { SessionRequest } from "@opencode/plugin/promise/session"

// Stay well below the host's own 51,200-byte tool output cap, or this rarely applies.
const defaults = { thresholdChars: 30_000, headChars: 16_000, tailChars: 4_000 }
const marker = "[Harness spill]"
// OpenCode's own cut notice (core/src/tool-output.ts, cutNote), left between
// the two ends it keeps. Its file holds what this text no longer does.
const cut = /(?:^|\n\n)\[(?:(?:part of )?lines? \d+(?:-\d+)? of \d+ cut \([^)\n]+\)|[\d.]+ (?:bytes?|KB|MB) cut); full output saved to ([^\]\n]+)\](?=\n|$)/g

export type SpillOptions = {
  thresholdChars?: number
  headChars?: number
  tailChars?: number
}

function digest(...parts: string[]) {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)
}

function headSlice(text: string, count: number) {
  let end = Math.min(count, text.length)
  if (end > 0 && end < text.length) {
    const unit = text.charCodeAt(end - 1)
    if (unit >= 0xd800 && unit <= 0xdbff) end--
  }
  return text.slice(0, end)
}

function tailSlice(text: string, count: number) {
  let start = Math.max(text.length - count, 0)
  if (start > 0 && start < text.length) {
    const unit = text.charCodeAt(start)
    if (unit >= 0xdc00 && unit <= 0xdfff) start++
  }
  return text.slice(start)
}

// Output can quote other notices. The real one sits between two similar halves.
// Never check the file: the same text must always give the same preview.
function original(text: string) {
  const distance = (match: RegExpExecArray) => Math.abs(match.index - text.length / 2)
  let nearest: RegExpExecArray | undefined
  for (const match of text.matchAll(cut)) if (!nearest || distance(match) < distance(nearest)) nearest = match
  return nearest?.[1]
}

// Keep large tool output retrievable without carrying it in every later model
// request. The session log keeps the original; only the request projection is
// rewritten to a bounded head/tail preview plus a stable local file path.
export function outputSpill(root?: string, options: SpillOptions = {}) {
  const base = root === undefined ? undefined : resolve(root)
  const thresholdChars = options.thresholdChars ?? defaults.thresholdChars
  const headChars = options.headChars ?? defaults.headChars
  const tailChars = options.tailChars ?? defaults.tailChars
  if (
    ![thresholdChars, headChars, tailChars].every(Number.isSafeInteger)
    || thresholdChars <= 0
    || headChars < 0
    || tailChars < 0
    || headChars + tailChars >= thresholdChars
  ) {
    throw new Error("spill thresholds must be integers with head + tail below the threshold")
  }

  let requests = 0
  let spilled = 0
  let removed = 0
  const savedFiles = new Map<string, string>()

  function remember(key: string, file: string) {
    savedFiles.set(key, file)
    if (savedFiles.size > 2_048) {
      const oldest = savedFiles.keys().next().value
      if (oldest !== undefined) savedFiles.delete(oldest)
    }
  }

  async function touched(file: string) {
    const now = new Date()
    await utimes(file, now, now)
  }

  async function safeDirectory(path: string) {
    const info = await lstat(path)
    if (
      !info.isDirectory()
      || (info.mode & 0o077) !== 0
      || (process.getuid && info.uid !== process.getuid())
      || await realpath(path) !== path
    ) throw new Error("Unsafe spill directory")
  }

  async function ensureDirectory(path: string) {
    try {
      await mkdir(path, { recursive: true, mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    await safeDirectory(path)
  }

  async function matching(file: string, bytes: Buffer) {
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.size !== bytes.length) return false
      return (await readFile(file)).equals(bytes)
    } catch {
      return false
    }
  }

  // Recognize only previews produced at the configured head/tail boundaries
  // with a consistent omission count, so a large output that merely quotes a
  // notice is still spilled.
  function isPreview(text: string) {
    const lengths = headChars === 0 ? [0] : [headChars, headChars - 1]
    for (const length of lengths) {
      if (text.slice(length, length + 2) !== "\n\n") continue
      const rest = text.slice(length + 2)
      const match = /^\[Harness spill\] (\d+) chars omitted from tool output \((\d+) chars total\)\.\nFull output: [^\n]+\n(?:Copy already cut by OpenCode: [^\n]+\n)?Use read with offset\/limit or grep on this path to access the rest\.\n\n/.exec(rest)
      if (!match) continue
      const tail = rest.slice(match[0].length)
      if (tail.length > tailChars) continue
      const omitted = Number(match[1])
      const total = Number(match[2])
      if (!Number.isSafeInteger(omitted) || !Number.isSafeInteger(total)) continue
      if (omitted <= 0 || total <= thresholdChars) continue
      if (omitted + length + tail.length !== total) continue
      return true
    }
    return false
  }

  async function save(sessionID: string, callID: string, text: string) {
    if (!base) return
    const content = digest("content", text)
    const key = `${sessionID}\0${callID}\0${content}`
    const bytes = Buffer.from(text, "utf8")
    const cached = savedFiles.get(key)
    if (cached) {
      if (await matching(cached, bytes)) {
        await touched(cached)
        return cached
      }
      savedFiles.delete(key)
    }

    const directory = join(base, digest("session", sessionID))
    const file = join(directory, `${digest("call", sessionID, callID, content)}.txt`)
    await ensureDirectory(base)
    await ensureDirectory(directory)
    try {
      const info = await lstat(file)
      if (!info.isFile() || !(await matching(file, bytes))) throw new Error("existing spill file contents differ")
      await touched(file)
      remember(key, file)
      return file
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }

    // Publish atomically with a no-clobber link so a partial temp file can
    // never be mistaken for the complete output by another request.
    const temp = join(directory, `.${process.pid}-${randomBytes(6).toString("hex")}.tmp`)
    try {
      await writeFile(temp, bytes, { mode: 0o600, flag: "wx" })
      try {
        await link(temp, file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await matching(file, bytes))) throw error
      }
    } finally {
      await unlink(temp).catch(() => {})
    }
    remember(key, file)
    return file
  }

  async function cleanup(maxAgeMs = 7 * 24 * 60 * 60 * 1_000) {
    if (!base) return
    try {
      await safeDirectory(base)
    } catch {
      return
    }
    let sessions: Dirent[]
    try {
      sessions = await readdir(base, { withFileTypes: true })
    } catch {
      return
    }
    const cutoff = Date.now() - maxAgeMs
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const directory = join(base, session.name)
      let files: Dirent[]
      try {
        await safeDirectory(directory)
        files = await readdir(directory, { withFileTypes: true })
      } catch {
        continue
      }
      let remaining = 0
      for (const file of files) {
        if (!file.isFile()) {
          remaining++
          continue
        }
        const path = join(directory, file.name)
        try {
          const info = await lstat(path)
          if (info.isFile() && info.mtimeMs < cutoff) await unlink(path)
          else remaining++
        } catch {
          remaining++
        }
      }
      if (!remaining) await rmdir(directory).catch(() => {})
    }
  }

  async function apply(event: SessionRequest) {
    if (!base) return
    let changed = false
    let selected = 0
    let saved = 0
    const messages = await Promise.all(event.messages.map(async message => {
      if (message.role !== "tool" || !message.content.length) return message
      let messageChanged = false
      const content = await Promise.all(message.content.map(async part => {
        if (part.type !== "tool-result" || !part.id || part.name === "read" || !part.result) return part
        const { type, value } = part.result
        let text: string
        if (type === "text" && typeof value === "string") {
          text = value
        } else if (
          type === "content"
          && Array.isArray(value)
          && value.length > 0
          && value.every(item => item.type === "text" && typeof item.text === "string")
        ) {
          text = value.map(item => item.text).join("\n")
        } else return part
        if (text.length <= thresholdChars || isPreview(text)) return part
        let file: string | undefined
        try {
          file = await save(String(event.sessionID), String(part.id), text)
        } catch {
          return part
        }
        if (!file) return part
        const head = headSlice(text, headChars)
        const tail = tailSlice(text, tailChars)
        const omitted = text.length - head.length - tail.length
        const source = original(text)
        const preview = head
          + `\n\n${marker} ${omitted} chars omitted from tool output (${text.length} chars total).\n`
          + (source ? `Full output: ${source}\nCopy already cut by OpenCode: ${file}\n` : `Full output: ${file}\n`)
          + "Use read with offset/limit or grep on this path to access the rest.\n\n"
          + tail
        if (preview.length >= text.length) return part
        const result = type === "text"
          ? { ...part.result, type: "text" as const, value: preview }
          : { ...part.result, type: "content" as const, value: [{ type: "text" as const, text: preview }] }
        messageChanged = true
        selected++
        saved += text.length - preview.length
        return { ...part, result }
      }))
      if (!messageChanged) return message
      changed = true
      return { ...message, content }
    }))
    if (!changed) return
    event.messages = messages
    requests++
    spilled += selected
    removed += saved
  }

  function report() {
    if (!requests) return ""
    return `\n\n툴 출력 spill · 로드 이후 요청별 누적\n적용 요청 ${requests} · 대체 ${spilled} · 본문 절감 ${removed}자`
  }

  return { apply, cleanup, report }
}
