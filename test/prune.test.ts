import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "vitest"
import { build } from "./fixture.ts"

const { codePointLength, pruneMarker, toolResultPruner }: typeof import("../src/prune.js") = await import(
  join(build, "prune.js")
)
type Pruner = ReturnType<typeof toolResultPruner>
type Part = {
  type: string
  id?: string
  name?: string
  text?: string
  result?: { type: string; value: unknown }
}
type Message = { role: string; content: Part[] }

const user = (): Message => ({ role: "user", content: [{ type: "text", text: "private request" }] })
const tool = (id: string, value: unknown, type = "text"): Message => ({
  role: "tool",
  content: [{ type: "tool-result", id, name: "bash", result: { type, value } }],
})
function request(messages: Message[]) {
  return { sessionID: "ses_prune", messages } as unknown as Parameters<Pruner["apply"]>[0]
}
function rows(event: Parameters<Pruner["apply"]>[0]) {
  return event.messages as unknown as Message[]
}
function value(message: Message | undefined) {
  const result = message?.content[0]?.result?.value
  assert.ok(typeof result === "string")
  return result
}

test("prunes over-budget text to 4,096 head, marker and 1,024 tail", () => {
  const pruner = toolResultPruner()
  const text = `HEAD-${"x".repeat(9_000)}-TAIL`
  const messages = [user(), tool("call-1", text)]
  const original = structuredClone(messages)
  const event = request(messages)
  pruner.apply(event)
  const out = value(rows(event)[1])
  const points = Array.from(text)
  assert.equal(out, points.slice(0, 4_096).join("") + pruneMarker + points.slice(-1_024).join(""))
  assert.equal(codePointLength(out), 4_096 + codePointLength(pruneMarker) + 1_024)
  assert.deepEqual(messages, original)
  assert.match(
    pruner.report(),
    new RegExp(`적용 요청 1 · 대체 1 · 본문 절감 ${points.length - codePointLength(out)} 코드 포인트`),
  )
})

test("leaves results at the threshold and already pruned results unchanged", () => {
  const pruner = toolResultPruner()
  const exact = "a".repeat(8_192)
  const event = request([tool("exact", exact)])
  pruner.apply(event)
  assert.equal(value(rows(event)[0]), exact)
  assert.equal(pruner.report(), "")

  const over = request([tool("over", "b".repeat(8_193))])
  pruner.apply(over)
  const pruned = value(rows(over)[0])
  assert.match(pruned, /\[\.\.\. tool result middle pruned \.\.\.\]/)
  assert.match(pruner.report(), /적용 요청 1 · 대체 1/)

  const again = request([tool("over", pruned)])
  pruner.apply(again)
  assert.equal(value(rows(again)[0]), pruned)
  assert.match(pruner.report(), /적용 요청 1 · 대체 1/)
})

test("counts Unicode code points and never splits surrogate pairs", () => {
  const pruner = toolResultPruner({ thresholdChars: 100, headChars: 20, tailChars: 10 })
  const text = "😀".repeat(120)
  const event = request([tool("emoji", text)])
  pruner.apply(event)
  const out = value(rows(event)[0])
  assert.equal(out, "😀".repeat(20) + pruneMarker + "😀".repeat(10))
  assert.equal(codePointLength(out), 20 + codePointLength(pruneMarker) + 10)
  assert.doesNotMatch(out, /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/)
  for (const options of [
    { thresholdChars: 0 },
    { thresholdChars: 1.5 },
    { headChars: -1 },
    { tailChars: -1 },
    { thresholdChars: 60, headChars: 20, tailChars: 10 },
  ]) assert.throws(() => toolResultPruner(options))
})

test("prunes text blocks in order while preserving rich blocks and marker placement", () => {
  const pruner = toolResultPruner({ thresholdChars: 100, headChars: 20, tailChars: 10 })
  const image = { type: "image", data: "private-image" }
  const blocks = [
    { type: "text", text: "a".repeat(30) },
    image,
    { type: "text", text: "b".repeat(50) },
    { type: "text", text: "c".repeat(30) },
  ]
  const original = structuredClone(blocks)
  const event = request([tool("content", blocks, "content")])
  pruner.apply(event)
  const out = rows(event)[0]!.content[0]!.result!.value
  assert.ok(Array.isArray(out))
  assert.deepEqual(out, [
    { type: "text", text: "a".repeat(20) + pruneMarker },
    image,
    { type: "text", text: "c".repeat(10) },
  ])
  assert.deepEqual(blocks, original)
})

test("handles block boundaries, single-block spans and emoji across content blocks", () => {
  const pruner = toolResultPruner({ thresholdChars: 80, headChars: 20, tailChars: 10 })
  const boundary = request([
    tool(
      "boundary",
      [
        { type: "text", text: "a".repeat(20) },
        { type: "text", text: "b".repeat(70) },
      ],
      "content",
    ),
  ])
  pruner.apply(boundary)
  assert.deepEqual(rows(boundary)[0]!.content[0]!.result!.value, [
    { type: "text", text: "a".repeat(20) },
    { type: "text", text: pruneMarker + "b".repeat(10) },
  ])

  const single = request([tool("single", [{ type: "text", text: "x".repeat(120) }], "content")])
  pruner.apply(single)
  assert.deepEqual(rows(single)[0]!.content[0]!.result!.value, [
    { type: "text", text: "x".repeat(20) + pruneMarker + "x".repeat(10) },
  ])

  const emojiPruner = toolResultPruner({ thresholdChars: 100, headChars: 20, tailChars: 10 })
  const image = { type: "image", data: "private-image" }
  const emoji = request([
    tool(
      "emoji-blocks",
      [
        { type: "text", text: "😀".repeat(60) },
        image,
        { type: "text", text: "😀".repeat(60) },
      ],
      "content",
    ),
  ])
  emojiPruner.apply(emoji)
  const out = rows(emoji)[0]!.content[0]!.result!.value
  assert.ok(Array.isArray(out))
  assert.deepEqual(out, [
    { type: "text", text: "😀".repeat(20) + pruneMarker },
    image,
    { type: "text", text: "😀".repeat(10) },
  ])
  assert.doesNotMatch(JSON.stringify(out), /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/)
})

test("leaves small, non-text, rich-only and unrelated results unchanged", () => {
  const pruner = toolResultPruner({ thresholdChars: 100, headChars: 20, tailChars: 10 })
  const image = { type: "image", data: "private-image" }
  const messages: Message[] = [
    user(),
    tool("small", "x".repeat(100)),
    tool("json", { data: "a".repeat(200) }, "json"),
    tool("rich", [image], "content"),
    tool("mixed-small", [{ type: "text", text: "a".repeat(50) }, image], "content"),
    { role: "assistant", content: [{ type: "text", text: "private-answer" }] },
  ]
  const original = structuredClone(messages)
  const event = request(messages)
  pruner.apply(event)
  assert.deepEqual(rows(event), original)
  assert.equal(pruner.report(), "")
})

test("prunes multiple results in one request and counts replacements", () => {
  const pruner = toolResultPruner({ thresholdChars: 100, headChars: 20, tailChars: 10 })
  const event = request([tool("one", "a".repeat(120)), tool("two", "b".repeat(140))])
  pruner.apply(event)
  assert.match(value(rows(event)[0]), /\[\.\.\. tool result middle pruned \.\.\.\]/)
  assert.match(value(rows(event)[1]), /\[\.\.\. tool result middle pruned \.\.\.\]/)
  assert.match(pruner.report(), /적용 요청 1 · 대체 2 · 본문 절감 122 코드 포인트/)
})
