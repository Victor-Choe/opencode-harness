import assert from "node:assert/strict"
import { once } from "node:events"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { OpenCode } from "@opencode/client"
import { Host } from "@opencode/plugin/host"

const paths = Host.resolve({ directory: process.cwd() })
const { default: server } = await Host.load(paths.server)
const { default: tui } = await Host.load(paths.tui)
const { Stats } = await Host.load(paths.rpc)
const location = { directory: "/private/project", project: { id: "private-project", canonical: "/private/project" } }
const model = { providerID: "openai", id: "gpt-5" }
let seq = 0

function event(type, created, data = {}) {
  return {
    type: `session.${type}`, created, id: `private-event-${++seq}`, location,
    data: { sessionID: "private-session", ...data },
  }
}

function memory() {
  const rows = new Map()
  return {
    rows,
    async get(key) { return rows.get(key) },
    async set(key, value) { rows.set(key, structuredClone(value)) },
    async remove(key) { rows.delete(key) },
    async scan({ prefix, limit, after = "" }) {
      const keys = [...rows.keys()].filter(key => key.startsWith(prefix) && key > after).sort()
      const entries = keys.slice(0, limit).map(key => ({ key, value: rows.get(key) }))
      return { entries, next: keys.length > limit ? entries.at(-1).key : undefined }
    },
  }
}

// Exercise the built V2 package, using only in-memory storage and a synthetic event stream.
async function fixture(events, storage = memory(), scope = location, stream = "open") {
  const consumed = Promise.withResolvers()
  let summary, signal, subscribed
  const cleanup = await server.setup({
    location: scope, storage,
    rpc: { async register(definition, handlers) {
      assert.deepEqual(definition, Stats)
      summary = handlers.summary
    } },
    event: { async *subscribe(options) {
      signal = options.signal
      subscribed = options.types
      try {
        for (const item of events) if (subscribed.includes(item.type)) yield item
      } finally {
        consumed.resolve()
      }
      if (stream === "error") throw new Error("private stream error")
      if (stream === "open" && !signal.aborted) await once(signal, "abort")
    } },
  })
  await consumed.promise
  await setImmediate() // Let normal completion or iterator rejection reach the observer.
  const text = await summary({ workspaceID: scope.workspaceID })
  await cleanup()
  assert.ok(signal.aborted)
  return { text, summary, storage, subscribed }
}

test("SDK host loads both parts; the TUI slash command makes only one location-scoped read RPC", async () => {
  assert.equal(server.id, "victor-choe-harness")
  const { summary } = await fixture([event("execution.failed", 10)])
  const requests = []
  const client = OpenCode.make({
    baseUrl: "http://fixture.invalid",
    fetch: async (url, init) => {
      requests.push([url.pathname, url.searchParams.get("location[directory]"), JSON.parse(init.body)])
      return Response.json({ output: await summary({}) })
    },
  })
  let command, message
  tui.setup({
    client, location: { directory: location.directory },
    keymap: { layer(factory) { command = factory().commands[0] } },
    ui: { dialog: { async alert(options) { message = options.message } } },
  })
  assert.equal(command.slash.name, "harness-stats")
  await command.run()
  assert.deepEqual(requests, [[`/api/rpc/${Stats.id}/summary`, location.directory, { input: {} }]])
  assert.match(message, /실행 종료 1건 · 실패 1/)
  assert.match(message, /작업 성공 여부와 무관/)
})

test("interleaved steps and reused tool IDs measure only paired intervals, including failures", async () => {
  const a = { assistantMessageID: "msg1" }
  const b = { assistantMessageID: "msg1", sessionID: "other-session" }
  const toolA = { ...a, id: "call" }
  const toolB = { ...b, id: "call" }
  const { text } = await fixture([
    event("step.started", 110, { ...a, started: 100, model, agent: "worker" }),
    event("step.started", 115, { ...b, started: 110, model, agent: "plan" }),
    event("step.first-token", 130, a),
    event("tool.input.started", 131, { ...toolA, name: "read" }),
    event("tool.input.started", 132, { ...toolB, name: "shell" }),
    event("tool.called", 135, toolA),
    event("tool.called", 140, toolB),
    event("tool.failed", 150, toolB),
    event("step.failed", 155, b),
    event("tool.success", 165, toolA),
    event("step.ended", 200, { ...a, finish: "tool-calls" }),
    event("retry.scheduled", 201, b),
    event("execution.interrupted", 202),
    event("execution.succeeded", 203),
    event("step.ended", 210, { ...b, finish: "error" }),
  ])
  assert.match(text, /실행 종료 2건 · 실패 0 · 중단 1/)
  assert.match(text, /재시도 예약 1건/)
  assert.match(text, /단계 3건 · 실패 2\n평균 73ms \(2건\) · 최대 100ms/)
  assert.match(text, /첫 토큰 평균 30ms \(1건\)/)
  assert.match(text, /worker openai\/gpt-5 · 1건\/실패 0 · 100ms/)
  assert.match(text, /plan openai\/gpt-5 · 1건\/실패 1 · 45ms/)
  assert.match(text, /도구 2건 · 실패 1\n평균 20ms \(2건\) · 최대 30ms/)
  assert.match(text, /shell · 1건\/실패 1 · 10ms/)
})

test("missing or foreign locations are ignored; persistence survives reload and isolates scopes", async () => {
  const other = { ...location, workspaceID: "other" }
  const { storage, text, summary } = await fixture([
    { ...event("execution.failed", 1), location: undefined },
    { ...event("execution.failed", 2), location: { directory: `${location.directory}/nested` } },
    { ...event("execution.failed", 3), location: other },
    event("execution.succeeded", 4),
  ])
  assert.match(text, /최근 기록 1건/)
  assert.match(await summary({ workspaceID: other.workspaceID }), /현재 워크스페이스/)
  assert.equal((await fixture([], storage)).text, text)
  assert.match((await fixture([], storage, other)).text, /최근 기록 0건/)
  const unrelated = { ...location, project: { ...location.project, id: "other" } }
  assert.match((await fixture([], storage, unrelated)).text, /최근 기록 0건/)
})

test("overlapping observers keep the latest 128 records without overwriting other projects", async () => {
  const storage = memory()
  const other = { ...location, project: { ...location.project, id: "other" } }
  await fixture([event("execution.failed", 1)], storage, other)
  await Promise.all([0, 1].map(offset => fixture(Array.from({ length: 80 }, (_, i) =>
    event(i < 16 ? "execution.failed" : "execution.succeeded", 2 * i + offset)), storage)))
  assert.equal(storage.rows.size, 129)
  assert.match((await fixture([], storage)).text, /실행 종료 128건 · 실패 0/)
  assert.match((await fixture([], storage, other)).text, /실행 종료 1건 · 실패 1/)
})

test("eviction omits missing durations and a replay cannot erase the measured sample", async () => {
  const starts = Array.from({ length: 257 }, (_, i) =>
    event("step.started", i, { started: i, agent: "build", model, assistantMessageID: `msg${i}` }))
  const end = event("step.ended", 300, { assistantMessageID: "msg256", finish: "stop" })
  const { text, storage } = await fixture([
    ...starts, event("step.failed", 290, { assistantMessageID: "msg0" }), end,
  ])
  assert.match(text, /단계 2건 · 실패 1\n평균 44ms \(1건\)/)
  assert.equal((await fixture([end], storage)).text, text)
})

test("never read payloads or errors; mask unknown IDs in both keys and displayed values", async () => {
  const secret = "private-api-key"
  const msg = { assistantMessageID: "private-message" }
  const tool = { ...msg, id: "private-tool" }
  const events = [
    event("step.started", 10, { ...msg, started: 1, agent: secret, model: { id: secret, providerID: secret } }),
    event("tool.input.started", 11, { ...tool, name: secret }),
    event("tool.called", 12, tool),
    event("tool.failed", 13, tool),
    event("step.failed", 14, msg),
    event("execution.failed", 15),
  ]
  for (const item of events) {
    for (const key of ["input", "content", "error", "native", "metadata", "files", "rawFinish"]) {
      Object.defineProperty(item.data, key, { get() { throw new Error(secret) } })
    }
  }
  const { storage, text, subscribed } = await fixture(events)
  assert.equal(storage.rows.size, 3)
  assert.match(text, /#[a-f0-9]{10}/)
  assert.doesNotMatch(JSON.stringify([...storage.rows]) + text, /private/)
  assert.ok(!subscribed.some(type => /text|reasoning|prompt|input\.delta/.test(type)))
})

test("a late partial observer cannot erase measured milliseconds or first-token timing", async () => {
  const storage = memory()
  const set = storage.set
  const paused = Promise.withResolvers()
  const resume = Promise.withResolvers()
  storage.set = async (key, value) => {
    if (value.first === null) {
      paused.resolve()
      await resume.promise
    }
    await set(key, value)
  }
  const at = 1_800_000_000_000
  const msg = { assistantMessageID: "step" }
  const start = event("step.started", at + 200, { ...msg, started: at, agent: "worker", model })
  const end = event("step.ended", at + 1600, { ...msg, finish: "stop" })
  const partial = fixture([end], storage)
  await paused.promise
  await fixture([start, event("step.first-token", at + 305, msg), end], storage)
  resume.resolve()
  assert.match((await partial).text, /worker openai\/gpt-5 · 1건\/실패 0 · 1600ms/)
  const { text } = await fixture([start, end], storage)
  assert.equal(storage.rows.size, 1)
  assert.match(text, /단계 1건 · 실패 0\n평균 1600ms \(1건\)/)
  assert.match(text, /첫 토큰 평균 305ms \(1건\)/)
})

test("exclusive scan cursors merge complementary tool observations across pages and legacy keys", async () => {
  const storage = memory()
  const scan = storage.scan
  storage.scan = options => scan({ ...options, limit: 1 })
  const tool = { assistantMessageID: "msg", id: "call" }
  const end = event("tool.success", 80, tool)
  await fixture([event("tool.input.started", 10, { ...tool, name: "read" }), end], storage)
  const [[key, row]] = storage.rows
  storage.rows.clear()
  storage.rows.set(key.split(":")[0], row)
  const { text } = await fixture([event("tool.called", 20, tool), end], storage)
  assert.match(text, /read · 1건\/실패 0 · 60ms/)
  assert.equal(storage.rows.size, 1)
})

test("transient per-event storage failures flag degraded collection and allow the next sample", async () => {
  for (const method of ["set", "scan"]) {
    const storage = memory()
    const original = storage[method]
    storage[method] = async (...args) => {
      storage[method] = original
      throw new Error("private transient failure")
    }
    const { text } = await fixture([event("execution.succeeded", 1), event("execution.failed", 2)], storage)
    assert.match(text, /일부 기록/)
    assert.match(text, /실행 종료 \d+건 · 실패 1/)
    assert.doesNotMatch(text, /private|중단되었습니다/)
  }
})

test("a pruning outage limits overflow and collection resumes after storage recovers", async () => {
  const storage = memory()
  const { set, remove } = storage
  let failures = 5, peak = 0
  storage.set = async (...args) => {
    await set(...args)
    peak = Math.max(peak, storage.rows.size)
  }
  storage.remove = async key => {
    if (failures-- > 0) throw new Error("private cleanup failure")
    await remove(key)
  }
  const events = Array.from({ length: 140 }, (_, i) => event("execution.succeeded", i))
  const { text } = await fixture([...events, event("execution.failed", 200)], storage)
  assert.equal(peak, 129)
  assert.equal(storage.rows.size, 128)
  assert.match(text, /일부 기록/)
  assert.match(text, /실행 종료 128건 · 실패 1/)
})

test("an unexpected iterator end or exception reports stopped, not a per-event failure", async () => {
  for (const stream of ["closed", "error"]) {
    const { text } = await fixture([event("execution.succeeded", 1)], memory(), location, stream)
    assert.match(text, /수집이 중단되었습니다/)
    assert.match(text, /실행 종료 1건/)
    assert.doesNotMatch(text, /private|일부 기록/)
  }
})

test("storage errors never escape into a session or become report content", async () => {
  const storage = memory()
  storage.scan = async () => { throw new Error("private credentials") }
  const { text } = await fixture([event("execution.succeeded", 1)], storage)
  assert.match(text, /저장된 통계를 읽지 못했습니다/)
  assert.doesNotMatch(text, /private/)
})
