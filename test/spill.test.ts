import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { test } from "vitest"
import { build } from "./fixture.ts"

const { outputSpill }: typeof import("../src/spill.js") = await import(join(build, "spill.js"))
type Spill = ReturnType<typeof outputSpill>
type Message = {
  role: string
  content: {
    type: string
    id?: string
    name?: string
    text?: string
    result?: { type: string; value: unknown }
  }[]
}

const user: Message = { role: "user", content: [{ type: "text", text: "private request" }] }
function tool(id: string, text: string, name = "bash"): Message {
  return { role: "tool", content: [{ type: "tool-result", id, name, result: { type: "text", value: text } }] }
}
function request(messages: Message[]) {
  return { sessionID: "ses_spill", messages } as unknown as Parameters<Spill["apply"]>[0]
}
function rows(event: Parameters<Spill["apply"]>[0]) {
  return event.messages as unknown as Message[]
}
function value(message: Message | undefined) {
  const result = message?.content[0]?.result?.value
  assert.ok(typeof result === "string")
  return result
}
function root() {
  return mkdtempSync(join(process.cwd(), ".fixtures-spill-"))
}

test("spills large tool output to a stable file and keeps head and tail", async () => {
  const directory = root()
  try {
    const spill = outputSpill(directory, { thresholdChars: 2_000, headChars: 500, tailChars: 200 })
    const text = `HEAD-${"x".repeat(3_000)}-TAIL`
    const event = request([user, tool("call-1", text)])
    await spill.apply(event)
    const replaced = value(rows(event)[1])
    assert.match(replaced, /^HEAD-/)
    assert.match(replaced, /\[Harness spill\] 2310 chars omitted/)
    assert.match(replaced, /Full output: \/.*\.txt/)
    assert.match(replaced, /-TAIL$/)
    const path = replaced.match(/Full output: (.+)\n/)?.[1]
    assert.ok(path)
    assert.equal(readFileSync(path, "utf8"), text)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
    assert.match(spill.report(), /적용 요청 1 · 대체 1/)
    assert.doesNotMatch(spill.report(), /HEAD|TAIL|private/)

    await spill.apply(event)
    assert.equal(value(rows(event)[1]), replaced)
    assert.match(spill.report(), /적용 요청 1 · 대체 1/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("spills text-only content results including quoted notices but leaves small, read, rich or failing results unchanged", async () => {
  const directory = root()
  try {
    const spill = outputSpill(directory, { thresholdChars: 2_000, headChars: 500, tailChars: 200 })
    const large = "x".repeat(3_000)
    const small = "x".repeat(100)
    const content = tool("content-1", "")
    const contentPart = content.content[0]
    assert.ok(contentPart)
    contentPart.result = { type: "content", value: [{ type: "text", text: large }] }
    const read = tool("read-1", large, "read")
    const rich = tool("rich-1", "")
    const richPart = rich.content[0]
    assert.ok(richPart)
    richPart.result = { type: "content", value: [{ type: "text", text: large }, { type: "image" }] }
    const marked = tool("marked-1", `[Harness spill] ${large}`)
    const event = request([user, tool("small-1", small), read, rich, marked, content])
    await spill.apply(event)
    const messages = rows(event)
    assert.equal(value(messages[1]), small)
    assert.equal(value(messages[2]), large)
    assert.deepEqual(messages[3]?.content[0]?.result, { type: "content", value: [{ type: "text", text: large }, { type: "image" }] })
    assert.match(value(messages[4]), /\[Harness spill\] 2316 chars omitted/)
    const replaced = messages[5]?.content[0]?.result?.value
    assert.ok(Array.isArray(replaced))
    assert.match((replaced[0] as { text: string }).text, /\[Harness spill\]/)
    assert.match(spill.report(), /적용 요청 1 · 대체 2/)

    const full = tool("fail-1", large)
    const failed = request([full])
    const blocked = outputSpill(join(directory, "occupied"), { thresholdChars: 2_000, headChars: 500, tailChars: 200 })
    writeFileSync(join(directory, "occupied"), "file")
    await blocked.apply(failed)
    assert.equal(value(rows(failed)[0]), large)
    assert.equal(blocked.report(), "")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("refreshes and recreates cached files, but keeps the original when an existing file differs", async () => {
  const directory = root()
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const text = "x".repeat(3_000)
    const spill = outputSpill(directory, options)
    const first = request([tool("call-1", text)])
    await spill.apply(first)
    const path = value(rows(first)[0]).match(/Full output: (.+)\n/)?.[1]
    assert.ok(path)
    rmSync(path)
    const afterDelete = request([tool("call-1", text)])
    await spill.apply(afterDelete)
    assert.equal(readFileSync(path, "utf8"), text)
    assert.ok(value(rows(afterDelete)[0]).includes(`Full output: ${path}`))

    writeFileSync(path, "partial")
    const fresh = outputSpill(directory, options)
    const mismatch = request([tool("call-1", text)])
    await fresh.apply(mismatch)
    assert.equal(value(rows(mismatch)[0]), text)
    assert.equal(readFileSync(path, "utf8"), "partial")
    assert.equal(fresh.report(), "")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("reuses files with extra links and rejects a corrupted cached file in the same instance", async () => {
  const directory = root()
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const text = "x".repeat(3_000)
    const spill = outputSpill(directory, options)
    const first = request([tool("call-1", text)])
    await spill.apply(first)
    const path = value(rows(first)[0]).match(/Full output: (.+)\n/)?.[1]
    assert.ok(path)
    linkSync(path, `${path}.link`)

    const restarted = outputSpill(directory, options)
    const linked = request([tool("call-1", text)])
    await restarted.apply(linked)
    assert.match(value(rows(linked)[0]), /\[Harness spill\]/)
    assert.ok(value(rows(linked)[0]).includes(`Full output: ${path}`))

    const cached = request([tool("call-1", text)])
    await spill.apply(cached)
    assert.match(value(rows(cached)[0]), /\[Harness spill\]/)

    const changed = "y".repeat(3_000)
    writeFileSync(path, changed)
    const corrupted = request([tool("call-1", text)])
    await spill.apply(corrupted)
    assert.equal(value(rows(corrupted)[0]), text)
    assert.equal(readFileSync(path, "utf8"), changed)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("compares spill files as UTF-8 bytes after restarts with lone surrogates", async () => {
  const directory = root()
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const text = `head-\uD800-${"x".repeat(3_000)}-tail`
    const spill = outputSpill(directory, options)
    const first = request([tool("surrogate-1", text)])
    await spill.apply(first)
    const replaced = value(rows(first)[0])
    assert.match(replaced, /\[Harness spill\]/)
    const path = replaced.match(/Full output: (.+)\n/)?.[1]
    assert.ok(path)
    assert.ok(readFileSync(path).equals(Buffer.from(text, "utf8")))

    const restarted = outputSpill(directory, options)
    const again = request([tool("surrogate-1", text)])
    await restarted.apply(again)
    assert.match(value(rows(again)[0]), /\[Harness spill\]/)
    assert.ok(value(rows(again)[0]).includes(`Full output: ${path}`))
    assert.match(restarted.report(), /적용 요청 1 · 대체 1/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("does not treat a quoted notice as its own preview", async () => {
  const directory = root()
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const spill = outputSpill(directory, options)
    const fake = `intro\n\n[Harness spill] 2300 chars omitted from tool output (3000 chars total).\nFull output: /tmp/example.txt\nUse read with offset/limit or grep on this path to access the rest.\n\n${"z".repeat(5_000)}`
    const event = request([tool("quote-1", fake)])
    await spill.apply(event)
    const replaced = value(rows(event)[0])
    assert.match(replaced, /\[Harness spill\]/)
    assert.ok(replaced.length < fake.length)
    const path = [...replaced.matchAll(/Full output: (.+)\n/g)].at(-1)?.[1]
    assert.ok(path)
    assert.notEqual(path, "/tmp/example.txt")
    assert.equal(readFileSync(path, "utf8"), fake)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("recognizes its own preview at small thresholds", async () => {
  const directory = root()
  try {
    const options = { thresholdChars: 100, headChars: 60, tailChars: 20 }
    const spill = outputSpill(directory, options)
    const text = "q".repeat(500)
    const event = request([tool("tiny-1", text)])
    await spill.apply(event)
    const preview = value(rows(event)[0])
    assert.ok(preview.length > options.thresholdChars)
    assert.match(preview, /\[Harness spill\]/)
    const again = request([tool("tiny-1", preview)])
    await spill.apply(again)
    assert.equal(value(rows(again)[0]), preview)
    assert.match(spill.report(), /적용 요청 1 · 대체 1/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("keeps the original when the spill directory is exposed or a symlink", async () => {
  const directory = root()
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const text = "x".repeat(3_000)
    chmodSync(directory, 0o755)
    const exposed = outputSpill(directory, options)
    const event = request([tool("unsafe-1", text)])
    await exposed.apply(event)
    assert.equal(value(rows(event)[0]), text)
    assert.equal(exposed.report(), "")

    chmodSync(directory, 0o700)
    const target = join(directory, "target")
    mkdirSync(target, { mode: 0o700 })
    const linkedPath = join(directory, "linked")
    symlinkSync(target, linkedPath)
    const linked = outputSpill(linkedPath, options)
    const linkedEvent = request([tool("unsafe-2", text)])
    await linked.apply(linkedEvent)
    assert.equal(value(rows(linkedEvent)[0]), text)
    assert.equal(linked.report(), "")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("handles concurrent writes of the same output from separate instances", async () => {
  const directory = root()
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const first = outputSpill(directory, options)
    const second = outputSpill(directory, options)
    const text = "c".repeat(3_000)
    for (let i = 0; i < 8; i++) {
      const id = `concurrent-${i}`
      const a = request([tool(id, text)])
      const b = request([tool(id, text)])
      await Promise.all([first.apply(a), second.apply(b)])
      const firstValue = value(rows(a)[0])
      const secondValue = value(rows(b)[0])
      const path = firstValue.match(/Full output: (.+)\n/)?.[1]
      assert.ok(path)
      assert.match(firstValue, /\[Harness spill\]/)
      assert.match(secondValue, /\[Harness spill\]/)
      assert.ok(secondValue.includes(`Full output: ${path}`))
      assert.equal(readFileSync(path, "utf8"), text)
    }
    assert.match(first.report(), /적용 요청 8 · 대체 8/)
    assert.match(second.report(), /적용 요청 8 · 대체 8/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("does not split UTF-16 surrogate pairs at preview boundaries", async () => {
  const directory = root()
  try {
    const spill = outputSpill(directory, { thresholdChars: 1_000, headChars: 6, tailChars: 5 })
    const text = `aaaaa😀${"x".repeat(2_000)}😀bbbb`
    const event = request([tool("emoji-1", text)])
    await spill.apply(event)
    const replaced = value(rows(event)[0])
    assert.match(replaced, /\[Harness spill\]/)
    const lone = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/
    assert.doesNotMatch(replaced, lone)
    assert.match(replaced, /^aaaaa\n\n/)
    assert.match(replaced, /bbbb$/)
    const path = replaced.match(/Full output: (.+)\n/)?.[1]
    assert.ok(path)
    assert.equal(readFileSync(path, "utf8"), text)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("uses the default 30,000 character threshold", async () => {
  const directory = root()
  try {
    const spill = outputSpill(directory)
    const below = request([tool("below-1", "x".repeat(30_000))])
    await spill.apply(below)
    assert.equal(value(rows(below)[0]), "x".repeat(30_000))
    const above = request([tool("above-1", "y".repeat(30_001))])
    await spill.apply(above)
    assert.match(value(rows(above)[0]), /\[Harness spill\] 10001 chars omitted/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("points to OpenCode's complete file when the output was already cut", async () => {
  const directory = root()
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const side = "x".repeat(1_500)
    for (const [index, note] of [
      "lines 1001-1100 of 2100 cut (500 bytes)",
      "part of line 2 of 2 cut (10 KB)",
      "17.0 MB cut",
    ].entries()) {
      const saved = `/data/tool-output/tool_${index}`
      // A quoted notice nearer the start must not win over the real one.
      const quoted = "a\n\n[1 KB cut; full output saved to /quoted]\n\nb"
      const text = `${quoted}${side}\n\n[${note}; full output saved to ${saved}]\n\n${side}`
      const spill = outputSpill(directory, options)
      const event = request([tool(`cut-${index}`, text)])
      await spill.apply(event)
      const preview = value(rows(event)[0])
      assert.equal(preview.match(/Full output: (.+)\n/)?.[1], saved)
      const copy = preview.match(/Copy already cut by OpenCode: (.+)\n/)?.[1]
      assert.ok(copy)
      assert.equal(readFileSync(copy, "utf8"), text)

      const again = request([tool(`cut-${index}`, text)])
      await outputSpill(directory, options).apply(again)
      assert.equal(value(rows(again)[0]), preview)
    }
    // An already projected result stays as it is, even above the threshold.
    const small = { thresholdChars: 100, headChars: 60, tailChars: 20 }
    const event = request([
      tool("twice", `${side}\n\n[17.0 MB cut; full output saved to /data/shell/a.out]\n\n${side}`),
    ])
    const spill = outputSpill(directory, small)
    await spill.apply(event)
    const once = value(rows(event)[0])
    await spill.apply(event)
    assert.equal(value(rows(event)[0]), once)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("cleanup removes old spill files and keeps fresh ones", async () => {
  const directory = root()
  try {
    const spill = outputSpill(directory, { thresholdChars: 2_000, headChars: 500, tailChars: 200 })
    const large = "x".repeat(3_000)
    const first = request([tool("old-1", large)])
    const second = request([tool("new-1", large)])
    await spill.apply(first)
    await spill.apply(second)
    const oldPath = value(rows(first)[0]).match(/Full output: (.+)\n/)?.[1]
    const newPath = value(rows(second)[0]).match(/Full output: (.+)\n/)?.[1]
    assert.ok(oldPath)
    assert.ok(newPath)
    utimesSync(oldPath, new Date(0), new Date(0))
    await spill.cleanup()
    assert.equal(existsSync(oldPath), false)
    assert.equal(existsSync(newPath), true)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
