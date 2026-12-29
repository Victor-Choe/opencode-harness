import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { test } from "vitest"
import { build } from "./fixture.ts"

const { incrementalContext }: typeof import("../src/progress.js") = await import(join(build, "progress.js"))
const { outputSpill }: typeof import("../src/spill.js") = await import(join(build, "spill.js"))
type Progress = ReturnType<typeof incrementalContext>
type Spill = ReturnType<typeof outputSpill>
type Message = {
  role: string
  content: {
    type: string
    id?: string
    name?: string
    input?: object
    text?: string
    result?: { type: string; value: unknown }
  }[]
}

const system = [{ type: "text", text: "stable system" }]
const user = (text = "private request"): Message => ({ role: "user", content: [{ type: "text", text }] })
function lookup(id: string, text: string): [Message, Message] {
  const input = { pattern: "same" }
  return [
    { role: "assistant", content: [{ type: "tool-call", id, name: "grep", input }] },
    { role: "tool", content: [{ type: "tool-result", id, name: "grep", result: { type: "text", value: text } }] },
  ]
}
function value(message: Message | undefined) {
  const text = message?.content[0]?.result?.value
  assert.ok(typeof text === "string")
  return text
}
async function project(progress: Progress, spill: Spill, history: Message[]) {
  const event = {
    sessionID: "ses_prefix",
    system: structuredClone(system),
    messages: structuredClone(history),
  }
  progress.context(event as unknown as Parameters<Progress["context"]>[0])
  await spill.apply(event as unknown as Parameters<Spill["apply"]>[0])
  assert.deepEqual(event.system, system)
  return event.messages
}
function boundary(id: string) {
  return createHmac("sha256", id).update("harness:lookup:v1").digest("hex").slice(0, 24)
}

test("preserves projected prefixes through progress rounds, spill reuse, cleanup and reloads", async () => {
  const directory = mkdtempSync(join(process.cwd(), ".fixtures-prefix-"))
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const progress = incrementalContext()
    const spill = outputSpill(directory, options)
    const history: Message[] = [user()]
    const large = "x".repeat(3_000)
    let previous = await project(progress, spill, history)
    const round = async (id: string, pattern: RegExp) => {
      history.push(...lookup(id, large))
      const projected = await project(progress, spill, history)
      assert.deepEqual(projected.slice(0, previous.length), previous)
      assert.match(value(projected.at(-1)), pattern)
      previous = projected
    }
    await round("1", /\[Harness spill\]/)
    await round("2", /identical visible output/)
    await round("3", /PROGRESS:/)
    await round("4", /duplicate withheld once/)
    assert.match(value(previous[2]), /\[Harness spill\]/)
    const path = value(previous[2]).match(/Full output: (.+)\n/)?.[1]
    assert.ok(path)

    utimesSync(path, new Date(0), new Date(0))
    await spill.cleanup()
    assert.equal(existsSync(path), false)
    const reloaded = await project(incrementalContext(), outputSpill(directory, options), history)
    assert.deepEqual(reloaded, previous)
    assert.equal(readFileSync(path, "utf8"), large)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("strips deterministic progress boundaries before spill across reloads and appends new steps only", async () => {
  const directory = mkdtempSync(join(process.cwd(), ".fixtures-prefix-"))
  try {
    const options = { thresholdChars: 2_000, headChars: 500, tailChars: 200 }
    const progress = incrementalContext()
    const spill = outputSpill(directory, options)
    const history: Message[] = [user()]
    const base = "y".repeat(2_500)
    const note = "\nEXPLORE: next"
    const [call, result] = lookup("framed-1", "")
    const part = result.content[0]
    assert.ok(part)
    part.result = { type: "text", value: `${base}${note}\n[Harness:v1:${boundary("framed-1")}:${note.length}]` }
    history.push(call, result)
    const first = await project(progress, spill, history)
    const preview = value(first[2])
    assert.match(preview, /\[Harness spill\]/)
    assert.doesNotMatch(preview, /\[Harness:v1:/)
    const path = preview.match(/Full output: (.+)\n/)?.[1]
    assert.ok(path)
    assert.equal(readFileSync(path, "utf8"), `${base}${note}`)

    const reloaded = await project(incrementalContext(), outputSpill(directory, options), history)
    assert.deepEqual(reloaded, first)
    history.push(...lookup("framed-2", "small"))
    const next = await project(progress, spill, history)
    assert.deepEqual(next.slice(0, first.length), first)
    assert.equal(value(next.at(-1)), "small")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
