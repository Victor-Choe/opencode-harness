import assert from "node:assert/strict"
import { join } from "node:path"
import { test, vi } from "vitest"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { build } from "./fixture.ts"

const { failureGuard }: typeof import("../src/guard.js") = await import(join(build, "guard.js"))
const warn = "GUARD: Repeated failure. Change approach before rerunning."
const stop =
  'GUARD: Stop this approach. Make no further attempts at it. Return RESULT with the evidence and "GUARD: repeated failure". The parent decides on escalation. Missing permissions or external prerequisites are BLOCKED, not an escalation.'
const input = Object.freeze({ command: "npm test", workdir: "app" })
type Guard = ReturnType<typeof failureGuard>
type Before = Parameters<Guard["before"]>[0]
type After = Parameters<Guard["after"]>[0]
type Options = {
  sessionID?: string
  agent?: string
  tool?: string
  input?: unknown
  codemode?: boolean
  messageID?: string
  id?: string
}
type Settlement = ReturnType<typeof shell> | ReturnType<typeof error> | ReturnType<typeof completed<string>>
const text = (text: string) => ({ type: "text", text })
const completed = <T>(content: T, metadata?: object, output?: unknown) => ({
  status: "completed" as const,
  result: { content, metadata, output },
})
const error = (message: string, extra?: { error?: unknown; metadata?: Record<string, unknown> }) => ({
  status: "error" as const,
  error: new ToolError({ message, ...extra }),
})
const shell = (exit = 2, output = "3 tests failed", extra?: object) =>
  completed(
    [text(output || "(no output)"), text(`Exit code: ${exit}`)],
    { status: "completed", exit, ...extra },
    { output, exitCode: exit, wallTimeSeconds: 0.1 },
  )

let serial = 0
function start(guard: Guard, options?: Options) {
  const call = Object.freeze({
    sessionID: "ses_a",
    agent: "worker",
    tool: "shell",
    input,
    codemode: false,
    messageID: "msg_a",
    id: `call_${++serial}`,
    ...options,
  })
  guard.before(call as Before)
  return <T extends object>(settlement: T) => {
    const event = { ...call, ...settlement }
    guard.after(event as unknown as After)
    return event
  }
}

function run(guard: Guard, options?: Options, result: Settlement = shell()) {
  const event = start(guard, options)(result)
  const content = event.status === "error" ? event.error.message : event.result.content
  const lines = typeof content === "string" ? content.split("\n") : content.map(part => part.text)
  return lines.filter(line => line?.includes("GUARD:")).join("\n")
}

function prompt(guard: Guard) {
  guard.prompt(
    Object.freeze({
      sessionID: "ses_a",
      messageID: `msg_${++serial}`,
      delivery: "steer",
      get prompt(): never {
        throw new Error("Do not read prompt text")
      },
    }) as unknown as Parameters<Guard["prompt"]>[0],
  )
}

const risk =
  "RISK: Reproduce the narrowest failing case before repeating the costly command, then run the full required check."

function timed() {
  let now = 0
  vi.spyOn(Date, "now").mockImplementation(() => now)
  return (finish: ReturnType<typeof start>, result: Settlement = shell(), ms = 60_000) => {
    now += ms
    const event = finish(result)
    const content = event.status === "error" ? event.error.message : event.result.content
    const lines = typeof content === "string" ? content.split("\n") : content.map(part => part.text)
    return lines.filter(line => /GUARD:|RISK:/.test(line))
  }
}

test("the first failed shell at 60 seconds gets exactly one risk hint", () => {
  const finish = timed()
  const guard = failureGuard()
  assert.deepEqual(finish(start(guard), shell(2, "fast"), 59_999), [])
  assert.deepEqual(finish(start(guard), shell(), 60_000), [risk])
  assert.deepEqual(finish(start(failureGuard()), error("failed"), 60_001), [risk])
})

test("only direct failed shells with an observed start qualify", () => {
  const finish = timed()
  const guard = failureGuard()
  const done = start(guard)
  assert.deepEqual(finish(done, shell(0)), [])
  assert.deepEqual(finish(done, shell()), []) // No remaining start for this call ID.
  assert.deepEqual(finish(start(guard, { tool: "read" }), error("missing")), [])
  assert.deepEqual(finish(start(guard, { codemode: true }), shell()), [])
  assert.deepEqual(finish(start(guard), shell(2, "direct")), [risk])
})

test("excluded slow outcomes get no risk hint", () => {
  const finish = timed()
  for (const result of [
    shell(2, "cancel", { interrupted: true }),
    shell(2, "late", { timeout: true }),
    shell(2, "background", { status: "running" }),
    error("denied", { error: { _tag: "Permission.BlockedError" } }),
    error("limit", { error: { type: "provider.rate-limit" } }),
  ]) {
    assert.deepEqual(finish(start(failureGuard()), result), [])
  }
  const guard = failureGuard()
  const comparison = { input: { command: "diff a b" } }
  assert.deepEqual(finish(start(guard, comparison), shell(1, "different")), [])
})

test("risk is once per session across commands and successes, until prompt or agent change", () => {
  const finish = timed()
  for (const agent of ["lead", "worker"]) {
    const guard = failureGuard()
    assert.deepEqual(finish(start(guard, { agent })), [risk])
    assert.deepEqual(finish(start(guard, { agent }), shell(2, "changed")), [])
    assert.deepEqual(finish(start(guard, { agent }), shell(0)), [])
    assert.deepEqual(finish(start(guard, { agent, input: { command: "other" } })), [])
    assert.deepEqual(finish(start(guard, { agent, sessionID: "ses_b" })), [risk])
    prompt(guard)
    assert.deepEqual(finish(start(guard, { agent })), [risk])
    assert.deepEqual(finish(start(guard, { agent: "solo" })), [risk])
  }
})

test("direct and held GUARD notices take precedence without consuming the slow hint", () => {
  const finish = timed()
  for (const held of [false, true]) {
    const guard = failureGuard()
    assert.deepEqual(finish(start(guard), shell(), 1), [])
    if (held) for (let i = 0; i < 2; i++) run(guard, { codemode: true, input: { command: "other" } })
    assert.deepEqual(finish(start(guard), held ? shell(2, "changed") : shell()), [held ? `Code Mode: ${warn}` : warn])
    assert.deepEqual(finish(start(guard), shell(2, "third")), [risk])
  }
})

test("exact thresholds: only the highest alert, including every third total after five", () => {
  const guard = failureGuard()
  assert.deepEqual(
    Array.from({ length: 11 }, () => run(guard)),
    ["", warn, stop, "", stop, "", "", stop, "", "", stop],
  )
})

test("successful edit/write/patch resets only still, and only within that session", () => {
  for (const tool of ["edit", "write", "patch"]) {
    const guard = failureGuard()
    const edit = { tool, input: { path: "a", content: "change" } }
    const other = { sessionID: "ses_b" }
    assert.equal(run(guard, other), "")
    for (const expected of ["", "", warn, "", stop, "", "", stop]) {
      assert.equal(run(guard), expected)
      run(guard, edit, completed("saved"))
    }
    assert.equal(run(guard, other), warn)
    assert.equal(run(guard), "")
    assert.equal(run(guard), warn)
    assert.equal(run(guard, edit, error("not saved")), "")
    assert.equal(run(guard), stop)
  }
})

test("the same input succeeds, clearing both counts; unrelated successes do not", () => {
  for (const tool of ["shell", "read", "edit", "write", "patch", "glob", "grep"]) {
    const guard = failureGuard()
    const options = { tool, input: tool === "shell" ? input : { path: "a" } }
    const fail = () => run(guard, options, tool === "shell" ? shell() : error("missing"))
    assert.equal(fail(), "")
    run(guard, { tool: "read", input: { path: "b" } }, completed("ok"))
    assert.equal(fail(), warn)
    run(guard, options, tool === "shell" ? shell(0) : completed("ok"))
    assert.deepEqual([fail(), fail(), fail()], ["", warn, stop])
  }
})

test("signatures ignore volatile values, not progress, exit code, or different failure text", () => {
  const guard = failureGuard()
  const a =
    "\x1b[31m3 failed\x1b[0m 10.2ms 2026-12-17T12:34:56.000Z 0xbeef /tmp/run-abc123/out" +
    " 00000000-0000-4000-9000-000000000001"
  const b =
    "3 failed 4 seconds 2026-12-18T13:22:44Z 0xABCD /tmp/run-fE3G7k/out" + " 12121212-1212-4123-8123-123456789abc"
  const fail = (output: string, exit?: number) => run(guard, {}, shell(exit, output))
  assert.equal(fail(a), "")
  assert.equal(fail(b), warn)
  assert.equal(fail(b.replace("3 failed", "2 failed")), "")
  assert.equal(fail(a), "")
  assert.equal(fail(a, 1), "")
  assert.equal(fail(a, 1), warn)
  assert.equal(fail(a.replace("failed", "passed"), 1), "")
  assert.equal(fail("/tmp/case-123456: 1 failure"), "")
  assert.equal(fail("/tmp/case-123457: 1 failure"), "")
  assert.equal(run(guard, {}, error(a)), "")
  assert.equal(run(guard, {}, error(b)), warn)
})

test("scope includes session, agent, tool and full input but not object field order or call ID", () => {
  const guard = failureGuard()
  assert.equal(run(guard), "")
  assert.equal(run(guard, { sessionID: "ses_b" }), "")
  assert.equal(run(guard, { input: { ...input, workdir: "other" } }), "")
  assert.equal(run(guard, { input: { ...input, command: "npm test 2" } }), "")
  assert.equal(run(guard, { input: { workdir: "app", command: "npm test" } }), warn)
  assert.equal(run(guard, { agent: "qa" }), "")
  assert.equal(run(guard), "")
  assert.equal(run(guard, { sessionID: "ses_b" }), warn)
  for (const tool of ["read", "write", "subagent", "subagent", "webfetch", "webfetch", "bash", "bash"]) {
    assert.equal(run(guard, { tool, input: { path: "a" } }, error("same")), "")
  }
})

test("parallel retries cannot advance a count; late duplicates and unmatched settlements do not count", () => {
  const guard = failureGuard()
  const first = start(guard, { messageID: "msg_1", id: "same" })
  const second = start(guard, { messageID: "msg_2", id: "same" })
  const third = start(guard)
  const original = shell()
  assert.equal(second(original).result, original.result)
  const retry = start(guard)
  assert.equal(first(original).result, original.result)
  assert.equal(second(original).result, original.result)
  assert.deepEqual(retry(original).result.content, [...original.result.content, text(warn)])
  assert.equal(third(original).result, original.result)
  assert.equal(run(guard), stop)
})

test("expected exit 1 is silent, but actual shell failures and grep exit 2 count", () => {
  const guard = failureGuard()
  for (const command of [
    "grep a file",
    "rg --files",
    "/usr/bin/diff a b",
    "cmp a b",
    "cat a | rg b",
    "git diff --exit-code",
  ]) {
    for (let i = 0; i < 3; i++) assert.equal(run(guard, { input: { command } }, shell(1, "differs")), "")
  }
  for (const result of [
    shell(1, ""),
    shell(1, " \n"),
    completed("(no output)\nExit code: 1", { status: "completed", exit: 1 }),
  ]) {
    for (let i = 0; i < 3; i++) assert.equal(run(guard, {}, result), "")
  }
  for (const [command, exit, output] of [
    ["grep a file", 2, "missing"],
    ["npm test", 2, ""],
    ["test grep", 1, "failed"],
  ] as const) {
    const fail = () => run(guard, { input: { command } }, shell(exit, output))
    assert.deepEqual([fail(), fail()], ["", warn])
  }
})

test("running, timed out, interrupted, killed, signalled and unknown exits are not success or failure", () => {
  const guard = failureGuard()
  assert.equal(run(guard), "")
  for (const metadata of [
    { status: "running" },
    { status: undefined },
    { timeout: true },
    { killed: true },
    { signal: "SIGTERM" },
    { interrupted: true },
    { aborted: true },
    { exit: "2" },
    { exit: null },
    { exit: NaN },
  ]) {
    for (let i = 0; i < 3; i++) assert.equal(run(guard, {}, shell(2, "different", metadata)), "")
  }
  assert.equal(run(guard), warn)
})

test("permission, provider, abort and interruption errors never count or change", () => {
  const guard = failureGuard()
  for (const result of [
    error("denied", { error: { _tag: "Permission.BlockedError" } }),
    error("corrected", { error: { _tag: "Permission.CorrectedError" } }),
    error("auth", { error: { _tag: "AI.Error" } }),
    error("limit", { error: { type: "provider.rate-limit" } }),
    error("cancel", { error: new DOMException("cancel", "AbortError") }),
    error("The operation was aborted."),
    error("cancel", { error: { _tag: "Session.AbortedError" } }),
    error("timeout", { metadata: { timeout: true } }),
    error("interrupted", { metadata: { interrupted: true } }),
    error("aborted", { metadata: { aborted: true } }),
    error("Command interrupted by the user before it started."),
  ]) {
    for (let i = 0; i < 3; i++) assert.equal(start(guard)(result).error, result.error)
  }
})

test("primary prompts clear the task, including old in-flight calls, without touching other sessions", () => {
  for (const agent of ["lead", "build", "another-primary"]) {
    const guard = failureGuard()
    const call = { agent }
    assert.equal(run(guard, call), "")
    assert.equal(run(guard, { sessionID: "ses_b" }), "")
    const late = start(guard, call)
    prompt(guard)
    late(shell())
    assert.equal(run(guard, call), "")
    assert.equal(run(guard, { sessionID: "ses_b" }), warn)
  }
})

test("harness child prompts cap both counts at one without undoing edit progress", () => {
  for (const agent of ["worker-lite", "worker", "worker-hard", "orchestrator", "qa", "reviewer", "scout"]) {
    const guard = failureGuard()
    const fail = () => run(guard, { agent })
    assert.deepEqual([fail(), fail(), fail()], ["", warn, stop])
    const late = start(guard, { agent })
    prompt(guard)
    late(shell())
    assert.deepEqual([fail(), fail()], [warn, stop])
    run(guard, { agent, tool: "edit" }, completed("saved"))
    prompt(guard)
    assert.deepEqual([fail(), fail()], ["", warn])
  }
})

test("direct result and nested error keep all original text and metadata; no input or output rewrite", () => {
  const guard = failureGuard()
  const result = completed("original\n", { status: "completed", exit: 2 }, { output: "original\n" })
  Object.freeze(result.result)
  start(guard)(result)
  const after = start(guard)(result)
  assert.equal(after.input, input)
  assert.deepEqual(after.result, { ...result.result, content: `original\n\n\n${warn}` })
  assert.equal(after.result.output, result.result.output)
  const failure = error("outer", { error: new Error("inner"), metadata: { detail: "kept" } })
  const read = { tool: "read", input: { path: "file" } }
  start(guard, read)(failure)
  const { error: changed } = start(guard, read)(failure)
  assert.ok(changed instanceof ToolError)
  assert.equal(changed.error, undefined)
  assert.equal(changed.message, `outer\ninner\n\n${warn}`)
  assert.deepEqual(changed.metadata, failure.error.metadata)
  assert.equal((failure.error.error as Error).message, "inner")
})

test("Code Mode holds only the highest alert for this session's next direct settlement, even execute", () => {
  const guard = failureGuard()
  const outer = start(guard, { tool: "execute", input: { code: "..." } })
  const result = shell(2, "private-output")
  for (let i = 0; i < 3; i++) {
    const inner = start(guard, { codemode: true, input: { command: "private-command" } })(result)
    assert.equal(inner.result, result.result)
  }
  const failure = error("private-error")
  for (let i = 0; i < 2; i++) assert.equal(start(guard, { codemode: true })(failure).error, failure.error)
  assert.equal(run(guard, { sessionID: "ses_b" }), "")
  const parts = [text("original"), { type: "file", uri: "file:///a", mime: "image/png" }]
  assert.deepEqual(outer(completed(parts)).result.content, [...parts, text(`Code Mode: ${stop}`)])
  assert.equal(run(guard, { tool: "execute" }, completed("ok")), "")
})

test("held warnings reach errors and output-only results, but do not override a direct stop", () => {
  const guard = failureGuard()
  const queue = (command: string) => {
    for (let i = 0; i < 2; i++) run(guard, { codemode: true, input: { command } })
  }
  queue("a")
  assert.equal(start(guard, { tool: "execute" })(error("oops")).error.message, `oops\n\nCode Mode: ${warn}`)
  queue("b")
  assert.equal(
    start(guard, { tool: "execute" })(completed(undefined, {}, "hello")).result.content,
    `hello\n\nCode Mode: ${warn}`,
  )
  assert.equal(run(guard), "")
  assert.equal(run(guard), warn)
  queue("c")
  assert.equal(run(guard), stop)
  queue("d")
  assert.equal(run(guard, { agent: "lead" }), "")
})

test("Code Mode shares direct counts; a child resumes the task, a primary prompt drops it", () => {
  for (const agent of ["worker", "lead"]) {
    const guard = failureGuard()
    assert.equal(run(guard, { agent }), "")
    assert.equal(run(guard, { agent, codemode: true }), "")
    prompt(guard)
    assert.equal(
      run(guard, { agent, tool: "execute" }, completed("done")),
      agent === "worker" ? `Code Mode: ${warn}` : "",
    )
  }
})

test("256-entry LRU evicts the cold failure, not a refreshed one or every call in the session", () => {
  const guard = failureGuard()
  const fail = (id: number) => run(guard, { input: { command: `command ${id}` } })
  for (let i = 0; i < 256; i++) assert.equal(fail(i), "")
  assert.equal(fail(0), warn)
  assert.equal(fail(256), "")
  assert.equal(fail(0), stop)
  assert.equal(fail(1), "")
  const overlapping = Array.from({ length: 257 }, () => start(guard))
  overlapping[0]!(shell())
  assert.equal(run(guard), "")
  for (let i = 0; i < 256; i++) start(guard, { sessionID: `ses_${i}` })
  assert.equal(run(guard), "")
})

test("malformed, throwing and immutable hook arguments never escape as errors or promises", () => {
  const guard = failureGuard()
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error("bad getter")
      },
    },
  )
  for (const callback of Object.values(guard)) {
    for (const event of [null, undefined, false, {}, hostile, { sessionID: 1n }])
      assert.equal(Reflect.apply(callback, undefined, [event]), undefined)
  }
  const cyclic: { loop?: object } = {}
  cyclic.loop = cyclic
  for (const input of [1n, null, cyclic, hostile, { path: 1n }]) start(guard, { input })(error("bad input"))
  for (const result of [{ status: "completed" }, { status: "error", error: null }, completed(hostile, hostile)]) {
    start(guard)(result)
  }
  assert.equal(run(guard), "")
  const call = {
    sessionID: "ses_a",
    agent: "worker",
    tool: "shell",
    input,
    codemode: false,
    id: "call",
    messageID: "msg",
  }
  guard.before(call as Before)
  assert.equal(guard.after(Object.freeze({ ...call, ...shell() }) as unknown as After), undefined)
  assert.equal(run(guard), stop)
})
