import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { beforeEach, test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { promisify } from "node:util"
import { OpenCode } from "@opencode/client"
import { Host } from "@opencode/plugin/host"
import { createPluginSources } from "@opencode/plugin/source"
import { clone } from "./fixture.mjs"

const location = { directory: "/private/project", project: { id: "private-project", canonical: "/private/project" } }
const model = { providerID: "openai", id: "gpt-5" }
let seq = 0
let temp, root, dir, file, server, tui, Stats

beforeEach(async t => {
  const copy = clone()
  t.after(copy.cleanup)
  temp = copy.temp
  root = copy.root
  process.env.XDG_DATA_HOME = join(temp, "xdg")
  dir = join(root, "data")
  file = join(dir, "harness.db")
  const paths = Host.resolve({ directory: root })
  const sources = createPluginSources(async () => {})
  t.after(() => sources.dispose())
  server = (await sources.read(paths.server)).module.default
  tui = (await Host.load(paths.tui)).default
  Stats = (await Host.load(paths.rpc)).Stats
})

function rows() {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare("SELECT * FROM samples").all()
  } finally {
    db.close()
  }
}

function event(type, created, data = {}) {
  return {
    type: `session.${type}`, created, id: `private-event-${++seq}`, location,
    data: { sessionID: "private-session", ...data },
  }
}

const session = (sessionID, parentID, at = 0) => event("created", at, { sessionID, parentID })
const switchAgent = (sessionID, previous, agent, at) => event("agent.selected", at, { sessionID, previous, agent })
const shortID = id => createHash("sha256").update(JSON.stringify([id])).digest("hex").slice(0, 10)

function step(sessionID, agent, at, cost, variant = "medium", outcome = "ended") {
  const msg = { sessionID, assistantMessageID: `private-${at}` }
  return [
    event("step.started", at, { ...msg, started: at, agent, model: { ...model, variant } }),
    event(`step.${outcome}`, at + 1, {
      ...msg, cost, tokens: { input: 10, output: 3, reasoning: 2, cache: { read: 4, write: 1 } },
    }),
  ]
}

async function fixture(events, { scope = location, stream = "open", check, record } = {}) {
  const consumed = Promise.withResolvers()
  let summary, signal, subscribed, outcome
  const cleanup = await server.setup({
    location: scope,
    tool: { async transform(fn) { fn({ add(tool) { outcome = tool } }) } },
    permission: { async assert({ action, agent }) {
      assert.equal(action, "harness_outcome")
      assert.ok(["lead", "orchestrator", "reviewer", "qa"].includes(agent))
    } },
    get storage() { throw new Error("Host storage must not be used") },
    rpc: { async register(definition, handlers) {
      assert.deepEqual(definition, Stats)
      summary = handlers.summary
    } },
    event: { async *subscribe(options) {
      signal = options.signal
      subscribed = options.types
      try {
        for (const item of events) {
          if (typeof item === "function") await item()
          else if (subscribed.includes(item.type)) yield item
        }
      } finally {
        consumed.resolve()
      }
      if (stream === "error") throw new Error("private stream error")
      if (stream === "open" && !signal.aborted) await once(signal, "abort")
    } },
  })
  try {
    await consumed.promise
    await setImmediate()
    if (record) {
      assert.equal(outcome.name, "harness_outcome")
      await record(async (agent, sessionID, task_id, status, extra = {}) => {
        const result = await outcome.execute({ task_id, status, ...extra }, { agent, sessionID, id: "call", messageID: "msg" })
        return result.content === "Recorded."
      })
    }
    const text = await summary({ workspaceID: scope.workspaceID })
    await check?.(summary)
    return { text, subscribed }
  } finally {
    await cleanup()
    assert.ok(signal.aborted)
  }
}

test("the built TUI command makes only one location-scoped read RPC", async () => {
  assert.equal(server.id, "victor-choe-harness")
  const requests = []
  let command, message
  await fixture([event("execution.failed", 10)], { check: async summary => {
    const client = OpenCode.make({
      baseUrl: "http://fixture.invalid",
      fetch: async (url, init) => {
        requests.push([url.pathname, url.searchParams.get("location[directory]"), JSON.parse(init.body)])
        return Response.json({ output: await summary({}) })
      },
    })
    tui.setup({
      client, location: { directory: location.directory },
      keymap: { layer(factory) { command = factory().commands[0] } },
      ui: { dialog: { async alert(options) { message = options.message } } },
    })
    assert.equal(command.slash.name, "harness-stats")
    await command.run()
  } })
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

test("one tree includes nested sessions, independent siblings, billed failures and only explicit tier switches", async () => {
  const events = [
    session("root"), session("coordinator", "root"), session("task", "coordinator"),
    session("direct", "coordinator"), session("parallel", "root"),
    ...step("root", "lead", 1, 0.01), ...step("coordinator", "orchestrator", 3, 0.02),
    ...step("task", "worker-lite", 5, 0), ...step("parallel", "worker", 7, 0.25),
    ...step("direct", "worker-hard", 9, 0.5, "xhigh"),
    switchAgent("task", "worker-lite", "worker", 11),
    ...step("task", "worker", 12, 0.03, "medium", "failed"),
    switchAgent("task", "worker", "worker-hard", 14), ...step("task", "worker-hard", 15, 0.04, "xhigh"),
    switchAgent("parallel", "worker", "qa", 17),
  ]
  const { text } = await fixture(events)
  assert.match(text, /트리 1개 \/ 세션 5개 \/ 단계 7건/)
  assert.match(text, /합계 \$0\.85 · 토큰 140 \(캐시 28\/7\)/)
  assert.match(text, /입력 70 · 출력 21 · 추론 14/)
  assert.match(text, /lite → worker 1건 · worker → hard 1건/)
  assert.match(text, /승급 세션 단계별 비용·토큰\nworker-lite · \$0 · 토큰 20 .*\nworker · \$0\.03 .*\nworker-hard · \$0\.04 /)
  assert.match(text, /worker-hard · \$0\.54 · 토큰 40/)
  assert.match(text, /openai\/gpt-5#medium · \$0\.31 · 토큰 100/)
  assert.match(text, /openai\/gpt-5#xhigh · \$0\.54 · 토큰 40/)
  assert.ok(text.includes(`${shortID("root")}/${shortID("task")} · $0.07 · 토큰 60`))
  assert.ok(text.includes(`${shortID("root")} · $0.85 · 토큰 140`))
  assert.equal((await fixture(events)).text, text)
  assert.doesNotMatch((await fixture([], { scope: { ...location, workspaceID: "different" } })).text, /토큰 140/)
})

test("labels require role and lineage, deduplicate rounds and attribute quality to the first model", async () => {
  const lead = "ses_private_lead", parent = "ses_private_coord", task = "ses_private_first"
  const qa = "ses_private_qa", review = "ses_private_review"
  const events = [
    session(lead), session(parent, lead), session(task, parent), session(qa, parent), session(review, parent),
    ...step(task, "worker-lite", 1, 0, "low"), switchAgent(task, "worker-lite", "worker-hard", 3),
    ...step(task, "worker-hard", 4, 1, "xhigh"),
    session("ses_private_second", lead), ...step("ses_private_second", "worker", 6, 0.5),
    session("ses_private_third", lead), ...step("ses_private_third", "worker", 8, 0.4),
    session("ses_private_open", lead), step("ses_private_open", "worker", 10, 0.2)[0],
    session("ses_other"), session("ses_foreign", "ses_other"),
  ]
  const { text } = await fixture(events, { record: async mark => {
    for (const role of ["worker", "worker-lite", "worker-hard", "build", "orchestrator", "qa", "reviewer"])
      assert.equal(await mark(role, parent, task, "success"), false)
    assert.equal(await mark("lead", "ses_other", task, "success"), false)
    assert.equal(await mark("reviewer", "ses_foreign", task, "pass"), false)
    assert.equal(await mark("lead", lead, task, "success", { note: "private-payload" }), false)
    assert.equal(await mark("qa", qa, task, "failed"), true)
    assert.equal(await mark("qa", qa, task, "verified", { round: 2 }), true)
    assert.equal(await mark("reviewer", review, task, "changes_required"), true)
    assert.equal(await mark("reviewer", review, task, "changes_required"), true)
    assert.equal(await mark("reviewer", review, task, "pass"), false)
    assert.equal(await mark("reviewer", review, task, "pass", { round: 2 }), true)
    assert.equal(await mark("reviewer", review, task, "inconclusive", { round: 3 }), true)
    assert.equal(await mark("orchestrator", parent, task, "rework"), true)
    assert.equal(await mark("lead", lead, task, "success"), true)
    assert.equal(await mark("lead", lead, task, "failed"), false)
    assert.equal(await mark("lead", lead, "ses_private_second", "blocked"), true)
    assert.equal(await mark("lead", lead, "ses_private_third", "failed"), true)
  } })
  assert.match(text, /라벨 수집률 75\.0% \(3\/4\) · 미판정 1 · 차단 1/)
  assert.match(text, /성공률 50\.0% \(1\/2\) · 재작업률 33\.3% \(1\/3\)/)
  assert.match(text, /리뷰 반려율 50\.0% \(1\/2\) · 판정 보류 1/)
  assert.match(text, /QA 통과 1 · 실패 1 · 미검증 0/)
  assert.match(text, /openai\/gpt-5#low · 수집 100\.0% \(1\/1\) · 성공 100\.0%/)
  assert.match(text, /단계 건너뛰기 lite → hard 1건/)
  assert.doesNotMatch(text, /worker-hard · 수집/)
  assert.equal((await fixture([])).text, text)
  assert.doesNotMatch(readFileSync(file, "latin1") + text, /private/)
  const other = await fixture([], { scope: { ...location, workspaceID: "other" }, record: async mark => {
    assert.equal(await mark("lead", lead, task, "success"), false)
  } })
  assert.doesNotMatch(other.text, /작업 품질/)
})

test("only explicit new-session promotions merge tasks, including across reload", async () => {
  const lead = "ses_lead", first = "ses_lite", next = "ses_worker", last = "ses_hard"
  const events = [
    session(lead), session(first, lead), session(next, lead), session(last, lead),
    ...step(first, "worker-lite", 1, 0), ...step(next, "worker", 3, 0.2), ...step(last, "worker-hard", 5, 0.4),
    session("ses_outside", "ses_other"), ...step("ses_outside", "worker", 7, 0.1),
  ]
  const initial = await fixture(events)
  assert.match(initial.text, /미판정 4/)
  assert.match(initial.text, /lite → worker 0건 · worker → hard 0건/)
  const { text } = await fixture([], { record: async mark => {
    const link = next_session_id => mark("lead", lead, first, "escalated", { next_session_id })
    assert.equal(await link("ses_outside"), false)
    assert.equal(await link(first), false)
    assert.equal(await link(next), true)
    assert.equal(await link(next), true)
    assert.equal(await link(last), true)
    assert.equal(await mark("lead", lead, last, "success"), false)
    assert.equal(await mark("lead", lead, first, "success"), true)
  } })
  assert.match(text, /최초 담당 기준 2건/)
  assert.match(text, /lite → worker 1건 · worker → hard 1건/)
  assert.match(text, /승급 세션 단계별 비용·토큰\nworker-lite · \$0 · 토큰 20 .*\nworker · \$0\.2 .*\nworker-hard · \$0\.4 /)
  assert.match(text, /합계 \$0\.7 · 토큰 80/)
  assert.equal((await fixture([])).text, text)
})

test("a locked outcome write is nonfatal, remains unknown and expires with its tree", async () => {
  const child = "ses_child", lead = "ses_lead"
  await fixture([session(lead), session(child, lead), ...step(child, "worker", 1, 0.2)])
  const lock = new DatabaseSync(file)
  try {
    lock.exec("BEGIN IMMEDIATE")
    const result = await fixture([], { record: async mark => {
      assert.equal(await mark("lead", lead, child, "success"), false)
    } })
    assert.match(result.text, /일부 기록/)
    assert.match(result.text, /미판정 1/)
  } finally {
    lock.close()
  }
  await fixture([], { record: async mark => assert.equal(await mark("lead", lead, child, "success"), true) })
  const result = await fixture(Array.from({ length: 128 }, (_, i) => session(`root-${i}`, undefined, 100 + i)))
  assert.doesNotMatch(result.text, /작업 품질/)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM task_marks").get().n, 0)
  } finally { db.close() }
})

test("missing creation, start or usage is visible; late ancestry and duplicate measurements enrich exactly once", async () => {
  const [start, end] = step("orphan", "qa", 10, 0.00001234, "high")
  const { text } = await fixture([end, event("step.failed", 15, { sessionID: "orphan", assistantMessageID: "unknown" })])
  assert.match(text, /루트 생성 미관측 1개/)
  assert.match(text, /토큰 미보고 1건 \/ 비용 미보고 1건/)
  assert.match(text, /\? · \$0\.00001234\* · 토큰 20\*/)
  const late = await fixture([
    session("orphan", "middle"), session("middle", "root"), session("root"),
    ...step("root", "lead", 2, 1), start, end, end,
  ])
  assert.doesNotMatch(late.text, /루트 생성 미관측/)
  assert.match(late.text, /트리 1개 \/ 세션 2개 \/ 단계 3건/)
  assert.match(late.text, /합계 \$1\.00001234\* · 토큰 40\*/)
  assert.match(late.text, /openai\/gpt-5#high · \$0\.00001234 · 토큰 20/)
})

test("latency eviction cannot split usage, and pruning expires an entire inactive tree per scope", async () => {
  const events = [session("old"), session("old-child", "old"), ...step("old-child", "worker", 1, 7),
    session("long"), session("child", "long")]
  for (let i = 0; i < 140; i++) events.push(...step("child", "worker-lite", 10 + i * 2, 0.01))
  const { text } = await fixture(events)
  assert.match(text, /최근 기록 128건/)
  assert.match(text, /합계 \$8\.4 · 토큰 2820/)
  const extra = []
  for (let i = 0; i < 127; i++)
    extra.push(session(`extra-${i}`, undefined, 400 + i * 2), ...step(`extra-${i}`, "worker", 400 + i * 2, 0))
  const trimmed = await fixture(extra)
  assert.match(trimmed.text, /트리 128개 \/ 세션 128개 \/ 단계 267건/)
  assert.match(trimmed.text, /합계 \$1\.4 · 토큰 5340/)
  assert.ok(!trimmed.text.includes(shortID("old-child")))
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM usage_events").get().n, 267)
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [])
  } finally {
    db.close()
  }
})

test("TUI can select the final page of a long session list with a single summary request", async () => {
  const events = [session("root")]
  for (let i = 0; i < 13; i++)
    events.push(session(`child-${i}`, "root"), ...step(`child-${i}`, "worker", i * 2, i + 1))
  const { text } = await fixture(events)
  let command, page, requests = 0
  tui.setup({
    client: { rpc: () => ({ async summary() { requests++; return text } }) },
    location: { directory: location.directory },
    keymap: { layer(factory) { command = factory().commands[0] } },
    ui: { dialog: {
      async select({ options }) { return options.find(item => /^세션별.*\(2\/2\)$/.test(item.title)).value },
      async alert(options) { page = options },
    } },
  })
  await command.run()
  assert.equal(requests, 1)
  assert.match(page.title, /세션별/)
  assert.equal(page.message.split("\n").length, 1)
  assert.ok(page.message.includes(`${shortID("root")}/${shortID("child-0")} · $1 · 토큰 20`))
})

test("an existing samples-only database upgrades in place without fabricating past usage", async () => {
  await fixture([event("execution.failed", 1)])
  const db = new DatabaseSync(file)
  db.exec("DROP TABLE task_marks; DROP TABLE task_owners; DROP TABLE usage_events; DROP TABLE usage_sessions")
  db.close()
  assert.match((await fixture([])).text, /실행 종료 1건 · 실패 1/)
  const { text } = await fixture([session("new"), ...step("new", "worker", 2, 0.1)])
  assert.match(text, /실행 종료 1건 · 실패 1/)
  assert.match(text, /합계 \$0\.1 · 토큰 20/)
})

test("missing and foreign events are ignored; reopening preserves only matching scope", async t => {
  const close = t.mock.method(DatabaseSync.prototype, "close")
  const other = { ...location, workspaceID: "other" }
  const { text } = await fixture([
    { ...event("execution.failed", 1), location: undefined },
    { ...event("execution.failed", 2), location: { directory: `${location.directory}/nested` } },
    { ...event("execution.failed", 3), location: other },
    event("execution.succeeded", 4),
  ], { check: async summary => assert.match(await summary({ workspaceID: "other" }), /현재 워크스페이스/) })
  assert.equal(close.mock.callCount(), 1)
  assert.match(text, /최근 기록 1건/)
  assert.equal((await fixture([])).text, text)
  for (const scope of [other, { ...location, directory: "/other" }, { ...location, project: { ...location.project, id: "other" } }])
    assert.match((await fixture([], { scope })).text, /최근 기록 0건/)
})

test("independent writer processes atomically retain the latest 128 per scope", async () => {
  await fixture([event("execution.failed", 1)])
  const worker = `
    import { history } from "./dist/database.js"
    const db = history("other")
    for (let i = Number(process.argv[1]); i < 160; i += 2)
      db.append(i, String(i), { kind: "execution", status: "ended", label: "", ms: null, first: null })
    db.close()
  `
  await Promise.all(["0", "1"].map(i => promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker, i], { cwd: root })))
  const stored = rows()
  assert.equal(stored.length, 129)
  assert.equal(Math.min(...stored.filter(row => row.scope === "other").map(row => row.created)), 32)
  assert.match((await fixture([])).text, /실행 종료 1건 · 실패 1/)
})

test("eviction omits missing durations and a replay cannot erase a measured sample", async () => {
  const starts = Array.from({ length: 257 }, (_, i) =>
    event("step.started", i, { started: i, agent: "build", model, assistantMessageID: `msg${i}` }))
  const end = event("step.ended", 300, { assistantMessageID: "msg256", finish: "stop" })
  const { text } = await fixture([...starts, event("step.failed", 290, { assistantMessageID: "msg0" }), end])
  assert.match(text, /단계 2건 · 실패 1\n평균 44ms \(1건\)/)
  assert.equal((await fixture([end])).text, text)
})

test("no payload reads or sensitive values in SQLite, keys or report; restrictive modes", async () => {
  const secret = "private-api-key"
  const msg = { assistantMessageID: "private-message" }
  const tool = { ...msg, id: "private-tool" }
  const events = [
    session("private-session", "private-parent"),
    event("step.started", 10, { ...msg, started: 1, agent: secret, model: { id: secret, providerID: secret, variant: secret } }),
    event("tool.input.started", 11, { ...tool, name: secret }),
    event("tool.called", 12, tool),
    event("tool.failed", 13, tool),
    event("step.failed", 14, msg),
    event("execution.failed", 15),
  ]
  for (const item of events) {
    for (const key of ["input", "content", "error", "native", "metadata", "files", "rawFinish", "title", "slug", "output", "text"]) {
      Object.defineProperty(item.data, key, { get() { throw new Error(secret) } })
    }
  }
  const { text, subscribed } = await fixture(events, { check: async () => {
    for (const suffix of ["-wal", "-shm"]) assert.equal(statSync(file + suffix).mode & 0o777, 0o600)
  } })
  assert.equal(rows().length, 3)
  assert.match(text, /#[a-f0-9]{10}/)
  assert.doesNotMatch(readFileSync(file, "latin1") + text, /private/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.ok(!subscribed.some(type => /text|reasoning|prompt|input\.delta/.test(type)))
})

test("the SDK loads the same clone DB from a deep sibling, not cwd, HOME or XDG", async () => {
  await fixture([event("execution.failed", 1)])
  const sibling = join(temp, "sibling/packages/deep")
  mkdirSync(sibling, { recursive: true })
  const script = `
    const { Host } = await import("@opencode/plugin/host")
    const { createPluginSources } = await import("@opencode/plugin/source")
    const sources = createPluginSources(async () => {})
    const paths = Host.resolve({ directory: process.argv[1] })
    const server = (await sources.read(paths.server)).module.default
    let summary
    const close = await server.setup({
      location: ${JSON.stringify(location)},
      tool: { async transform() {} },
      rpc: { async register(_, handlers) { summary = handlers.summary } },
      event: { async *subscribe() {} },
    })
    console.log(await summary({}))
    await close()
    sources.dispose()
  `
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", script, root], {
    cwd: sibling, env: { HOME: temp, XDG_DATA_HOME: "", TMPDIR: temp },
  })
  assert.match(stdout, /실행 종료 1건 · 실패 1/)
  for (const path of [join(temp, ".local"), process.env.XDG_DATA_HOME, join(sibling, "data")])
    assert.ok(!existsSync(path))
})

test("overlapping readers preserve first-token milliseconds and combine partial tool observations", async () => {
  const at = 1_800_000_000_000
  const msg = { assistantMessageID: "step" }
  const start = event("step.started", at + 200, { ...msg, started: at, agent: "worker", model })
  const end = event("step.ended", at + 1600, { ...msg, finish: "stop" })
  const tool = { ...msg, id: "call" }
  const success = event("tool.success", at + 80, tool)
  await Promise.all([
    fixture([start, event("step.first-token", at + 305, msg), end, event("tool.input.started", at + 10, { ...tool, name: "read" }), success]),
    fixture([end, event("tool.called", at + 20, tool), success]),
  ])
  const { text } = await fixture([start, end])
  assert.equal(rows().length, 2)
  assert.match(text, /단계 1건 · 실패 0\n평균 1600ms \(1건\)/)
  assert.match(text, /첫 토큰 평균 305ms \(1건\)/)
  assert.match(text, /read · 1건\/실패 0 · 60ms/)
})

test("a busy database drops one write, warns and continues after lock release", async () => {
  await fixture([])
  const lock = new DatabaseSync(file)
  try {
    lock.exec("BEGIN IMMEDIATE")
    const { text } = await fixture([
      event("execution.succeeded", 1), () => lock.exec("ROLLBACK"), event("execution.failed", 2),
    ])
    assert.match(text, /일부 기록/)
    assert.match(text, /실행 종료 1건 · 실패 1/)
    assert.doesNotMatch(text, /중단되었습니다|busy|locked/i)
  } finally {
    lock.close()
  }
})

test("unexpected iterator end or exception reports stopped, not a per-event failure", async () => {
  for (const stream of ["closed", "error"]) {
    const { text } = await fixture([event("execution.succeeded", 1)], { stream })
    assert.match(text, /수집이 중단되었습니다/)
    assert.doesNotMatch(text, /private|일부 기록/)
  }
})

test("unsafe storage permissions, symlinks and corrupt databases fail closed without raw errors", async () => {
  const target = join(temp, "private")
  writeFileSync(target, "private contents", { mode: 0o600 })
  mkdirSync(dir, { mode: 0o700 })
  const failure = async () => {
    const { text } = await fixture([event("execution.failed", 1)])
    assert.match(text, /저장된 통계를 읽지 못했습니다/)
    assert.doesNotMatch(text, /private|SQLITE|fixtures/)
  }
  symlinkSync(target, file)
  await failure()
  assert.equal(readFileSync(target, "utf8"), "private contents")
  rmSync(file)
  chmodSync(dir, 0o755)
  await failure()
  chmodSync(dir, 0o700)
  writeFileSync(file, "private invalid database", { mode: 0o600 })
  await failure()
})

test("directory, DB and sidecar redirects are refused even for otherwise private files", async () => {
  const outside = join(temp, "outside")
  mkdirSync(outside, { mode: 0o700 })
  symlinkSync(outside, dir)
  const fails = async () => assert.match((await fixture([event("execution.failed", 1)])).text, /저장된 통계를 읽지 못했습니다/)
  await fails()
  assert.ok(!existsSync(join(outside, "harness.db")))
  rmSync(dir)
  mkdirSync(dir, { mode: 0o700 })
  const target = join(outside, "target")
  writeFileSync(target, "untouched", { mode: 0o600 })
  for (const suffix of ["", "-shm", "-wal", "-journal"]) {
    for (const link of [symlinkSync, linkSync]) {
      link(target, file + suffix)
      await fails()
      rmSync(file + suffix)
    }
    writeFileSync(file + suffix, "", { mode: 0o644 })
    chmodSync(file + suffix, 0o644)
    await fails()
    rmSync(file + suffix)
  }
  assert.equal(readFileSync(target, "utf8"), "untouched")
  assert.ok(!existsSync(process.env.XDG_DATA_HOME))
})

const migrate = () => promisify(execFile)(process.execPath, ["scripts/migrate-h2.mjs"], { cwd: root })

test("the whole local data tree and SQLite sidecars are excluded from Git", () => {
  const rules = readFileSync(".gitignore", "utf8").split(/\r?\n/)
  for (const rule of ["/data/", "*.db", "*.db-*"]) assert.ok(rules.includes(rule))
})

async function legacy() {
  // H2 and H3 use the same schema. Move only our closed fixture file.
  await fixture([event("execution.succeeded", 1)])
  const old = join(process.env.XDG_DATA_HOME, "opencode-harness")
  mkdirSync(old, { recursive: true, mode: 0o700 })
  const path = join(old, "harness.db")
  renameSync(file, path)
  return path
}

test("opt-in H2 snapshot includes committed WAL only; no overwrite, reset never re-imports", async () => {
  const path = await legacy()
  const old = new DatabaseSync(path)
  try {
    old.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE samples SET status='failed'")
    assert.ok(statSync(path + "-wal").size > 0)
    old.exec("BEGIN IMMEDIATE; UPDATE samples SET status='interrupted'")
    await migrate()
    old.exec("ROLLBACK")
    assert.equal(old.prepare("SELECT status FROM samples").get().status, "failed")
  } finally {
    old.close()
  }
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.match((await fixture([])).text, /실행 종료 1건 · 실패 1/)
  const before = readFileSync(file)
  await assert.rejects(migrate(), /No overwrite/)
  assert.deepEqual(readFileSync(file), before)
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(file + suffix, { force: true })
  assert.match((await fixture([])).text, /최근 기록 0건/)
  assert.ok(existsSync(path))
})

test("migration refuses orphan sidecars, invalid samples and linked sources without logging data", async () => {
  const path = await legacy()
  writeFileSync(file + "-wal", "", { mode: 0o600 })
  await assert.rejects(migrate(), /No overwrite/)
  rmSync(file + "-wal")
  linkSync(path, join(temp, "other"))
  await assert.rejects(migrate(), /No overwrite/)
  rmSync(join(temp, "other"))
  const old = new DatabaseSync(path)
  old.exec("UPDATE samples SET label='private-string'")
  old.close()
  await assert.rejects(migrate(), error => {
    assert.doesNotMatch(error.stdout + error.stderr, /private-string/)
    return true
  })
  assert.ok(!existsSync(file))
})
