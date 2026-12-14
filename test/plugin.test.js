import assert from "node:assert/strict"
import { execFile } from "node:child_process"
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

async function fixture(events, { scope = location, stream = "open", check } = {}) {
  const consumed = Promise.withResolvers()
  let summary, signal, subscribed
  const cleanup = await server.setup({
    location: scope,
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
