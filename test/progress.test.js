import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { build } from "./fixture.mjs"

const { incrementalContext } = await import(pathToFileURL(join(build, "progress.js")))
const a = "private A".repeat(100), b = "private B".repeat(100)
const user = { role: "user", content: [{ type: "text", text: "private request" }] }
const input = { path: "private.ts", offset: 1 }
const value = message => message.content[0].result.value
const project = (progress, messages) => {
  const event = { messages }
  progress.context(event)
  return event.messages
}

function lookup(id, text = a, name = "read", args = input) {
  return [
    { role: "assistant", content: [{ type: "tool-call", id, name, input: args }] },
    { role: "tool", content: [{ type: "tool-result", id, name, result: { type: "text", value: text } }] },
  ]
}

test("project only exact repeated lookups, preserve pairing, original history and stable request prefixes", () => {
  const progress = incrementalContext()
  const history = [user, ...lookup("1"), ...lookup("2"), ...lookup("3")]
  history[4].content[0].providerMetadata = { provider: { token: "private" } }
  const before = structuredClone(history)
  const first = project(progress, history)
  assert.deepEqual(history, before)
  assert.equal(value(first[2]), a)
  assert.match(value(first[4]), /identical visible output/)
  assert.doesNotMatch(value(first[4]), /private|PROGRESS/)
  assert.deepEqual(first[4].content[0], { ...history[4].content[0], result: first[4].content[0].result })
  assert.match(value(first[6]), /PROGRESS/)
  const delta = value(first[4]).length + value(first[6]).length - 2 * a.length
  assert.match(progress.report(), new RegExp(`적용 요청 1 · 참조 대체 2 · 본문 증감 ${delta}자 · 방향 전환 안내 1`))
  assert.doesNotMatch(progress.report(), /private/)
  const next = project(progress, [...history, ...lookup("4")])
  assert.deepEqual(next.slice(0, history.length), first)
  assert.doesNotMatch(value(next.at(-1)), /PROGRESS/)
  assert.equal(value(project(progress, history.slice(-2)).at(-1)), a)
})

test("new or reverted output, different page, task boundary and missing original never reuse stale evidence", () => {
  const progress = incrementalContext()
  for (const name of ["read", "grep", "glob"]) {
    const history = [...lookup("1", a, name), ...lookup("2", b, name), ...lookup("3", a, name),
      ...lookup("4", a, name, { ...input, offset: 2 }), user, ...lookup("5", a, name)]
    assert.equal(project(progress, history), history)
    assert.match(value(project(progress, [...history, ...lookup("6", a, name)]).at(-1)), /identical/)
  }
  assert.equal(progress.report().includes("참조 대체 3"), true)
})

test("never substitute shell, edits, hosted calls, mismatched pairs, failures or rich output", () => {
  const progress = incrementalContext()
  for (const name of ["shell", "patch", "subagent", "execute"]) {
    const history = [...lookup("1", a, name), ...lookup("2", a, name)]
    assert.equal(project(progress, history), history)
  }
  for (const change of [{ providerExecuted: true }, { namespace: "other" }, { name: "grep" }, { id: "foreign" }]) {
    const history = [...lookup("1"), ...lookup("2")]
    Object.assign(history[3].content[0], change)
    assert.equal(project(progress, history), history)
  }
  for (const result of [{ type: "error", value: a }, { type: "content", value: [{ type: "file" }] },
    { type: "json", value: a }, { type: "text", value: " " }]) {
    const history = [...lookup("1"), ...lookup("2"), ...lookup("3")]
    history[3].content[0].result = result
    assert.equal(project(progress, history), history)
  }
  assert.equal(progress.report(), "")
})

test("two complete repeat-only rounds trigger one hint; new evidence or an edit resets the streak", () => {
  const progress = incrementalContext()
  const search = id => lookup(id, "no matches", "grep", { pattern: "missing" })
  const batch = (i, other, split) => {
    const [call, result] = search(i)
    call.content.push(...other[0].content)
    if (split) return [call, result, other[1]]
    result.content.push(...other[1].content)
    return [call, result]
  }
  const history = [...search("1"), ...batch("2", search("3"), true),
    ...batch("4", lookup("5", "new"), false), ...search("6"), ...lookup("7", "ok", "patch"), ...search("8")]
  assert.equal(project(progress, history), history)
  const messages = project(progress, [...history, ...batch("9", search("10"), true), ...search("11")])
  assert.match(value(messages.at(-3)), /^no matches\nPROGRESS:/)
  assert.equal(JSON.stringify(messages).match(/PROGRESS:/g).length, 1)
})
