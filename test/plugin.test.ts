import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { beforeEach, test, vi } from "vitest"
import { setImmediate } from "node:timers/promises"
import { promisify } from "node:util"
import { OpenCode } from "@opencode/client"
import { Host } from "@opencode/plugin/host"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { createPluginSources } from "@opencode/plugin/source"
import { agents, clone, registry } from "./fixture.ts"

const location = { directory: "/private/project", project: { id: "private-project", canonical: "/private/project" } }
const model = { providerID: "openai", id: "gpt-5" }
let seq = 0
type Scope = typeof location & { workspaceID?: string }
type Compaction = SessionInput & { messages: object[]; result?: { summary: string } }
type SessionEvent = {
  type: `session.${string}`
  created: number
  id: string
  location?: Partial<Scope>
  data: { sessionID: string; tokens?: { input: number }; model?: typeof model } & Record<string, unknown>
}
type Registry = ReturnType<typeof registry>
type Tools = Registry["tools"]
type Hooks = Registry["hooks"]
type SessionInput = { sessionID: string }
type Command = { name: string; execute(input: SessionInput): Promise<void> }
type Commands = Map<string, Command>
type Summary = (input: { workspaceID?: string }) => Promise<string>
type Permission = { agent: string; action: string; resources: string[] }
type AgentList = { location: Scope; data: ReturnType<typeof agents> }
type Mark = (agent: string, sessionID: string, task: string, status: string, extra?: object) => Promise<boolean>
type Item = SessionEvent | ((mark: Mark, hooks: Hooks, commands: Commands) => void | Promise<void>)
type Options = {
  experimental?: {
    generate: {
      text(input: { prompt: string; model: object }, options: { signal: AbortSignal }): Promise<{ text: string }>
    }
  }
  scope?: Scope
  stream?: string
  check?(summary: Summary, tools: Tools, hooks: Hooks, commands: Commands): Promise<void>
  record?(mark: Mark): Promise<void>
  agent?: { list(): Promise<AgentList> }
  permission?: { assert(request: Permission): Promise<void> }
  host?: {
    hook?: undefined
    get?(input: SessionInput, options: { signal: AbortSignal }): Promise<object | void>
    list?(): Promise<void>
    compact?(input: SessionInput): Promise<void>
  }
}
type Server = {
  id: string
  setup(
    input: Pick<Options, "agent" | "permission" | "experimental"> & {
      location: Scope
      command: { transform(fn: (registry: { add(command: Command): void }) => void): Promise<void> }
      tool: Registry["tool"]
      session: Partial<Registry["session"]> & Omit<NonNullable<Options["host"]>, "hook">
      storage: never
      rpc: { register(definition: typeof Stats, handlers: { summary: Summary }): Promise<void> }
      event: { subscribe(options: { signal: AbortSignal; types: string[] }): AsyncIterable<SessionEvent> }
    },
  ): Promise<() => Promise<void>>
}
type Page = { title: string; message: string }
type Shortcut = { slash: { name: string }; run(): Promise<void> }
type Tui = {
  setup(input: {
    client: ReturnType<typeof OpenCode.make> | { rpc(): { summary(): Promise<string> } }
    location: Partial<Scope>
    keymap: { layer(factory: () => { commands: [Shortcut] }): void }
    ui: {
      dialog: {
        alert?(page: Page): Promise<void>
        select?(input: { options: { title: string; value: Page }[] }): Promise<Page | void>
      }
    }
  }): void
}
let temp: string,
  root: string,
  dir: string,
  file: string,
  server: Server,
  tui: Tui,
  Stats: typeof import("../src/rpc.js").Stats

beforeEach(async t => {
  const copy = clone()
  t.onTestFinished(copy.cleanup)
  temp = copy.temp
  root = copy.root
  vi.stubEnv("XDG_DATA_HOME", join(temp, "xdg"))
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", undefined)
  t.onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  dir = join(root, "data")
  file = join(dir, "harness.db")
  const paths = Host.resolve({ directory: root })
  const sources = createPluginSources(async () => {})
  t.onTestFinished(() => sources.dispose())
  server = ((await sources.read(paths.server!)) as { module: { default: Server } }).module.default
  tui = ((await Host.load(paths.tui!)) as { default: Tui }).default
  Stats = ((await Host.load(paths.rpc!)) as { Stats: typeof Stats }).Stats
})

function rows<Row extends Record<string, import("node:sqlite").SQLOutputValue>>(query = "SELECT * FROM samples") {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare(query).all() as Row[]
  } finally {
    db.close()
  }
}

function event(type: string, created: number, data: Record<string, unknown> = {}): SessionEvent {
  return {
    type: `session.${type}`,
    created,
    id: `private-event-${++seq}`,
    location,
    data: { sessionID: "private-session", ...data },
  }
}

const session = (sessionID: string, parentID?: string, at = 0) => event("created", at, { sessionID, parentID })
const switchAgent = (sessionID: string, previous: string, agent: string, at: number) =>
  event("agent.selected", at, { sessionID, previous, agent })
const shortID = (id: string) =>
  createHash("sha256")
    .update(JSON.stringify([id]))
    .digest("hex")
    .slice(0, 10)
const persisted = (text: string) => text.split("\n\n실행 진단 ·")[0]!

function step(
  sessionID: string,
  agent: string,
  at: number,
  cost: number,
  variant = "medium",
  outcome = "ended",
): [SessionEvent, SessionEvent] {
  const msg = { sessionID, assistantMessageID: `private-${at}` }
  return [
    event("step.started", at, { ...msg, started: at, agent, model: { ...model, variant } }),
    event(`step.${outcome}`, at + 1, {
      ...msg,
      cost,
      tokens: { input: 10, output: 3, reasoning: 2, cache: { read: 4, write: 1 } },
    }),
  ]
}

async function fixture(
  events: Item[],
  { scope = location, stream = "open", check, record, agent, permission, host, experimental }: Options = {},
) {
  const consumed = Promise.withResolvers<void>()
  const { tools, hooks, tool, session } = registry()
  const commands: Commands = new Map()
  let summary!: Summary, signal!: AbortSignal, subscribed!: string[]
  const mark: Mark = async (agent, sessionID, task_id, status, extra = {}) => {
    const outcome = tools.get("harness_outcome")!
    assert.equal(outcome.name, "harness_outcome")
    const result = await outcome.execute(
      { task_id, status, ...extra },
      { agent, sessionID, id: "call", messageID: "msg" },
    )
    return result.content === "Recorded."
  }
  const cleanup = await server.setup({
    location: scope,
    agent,
    experimental,
    command: {
      async transform(fn) {
        fn({
          add(command) {
            commands.set(command.name, command)
          },
        })
      },
    },
    tool,
    session: { ...session, ...host },
    permission: permission ?? {
      async assert({ action, agent }) {
        assert.equal(action, "harness_outcome")
        assert.ok(["lead", "solo", "orchestrator", "reviewer", "qa"].includes(agent))
      },
    },
    get storage(): never {
      throw new Error("Host storage must not be used")
    },
    rpc: {
      async register(definition, handlers) {
        assert.deepEqual(definition, Stats)
        summary = handlers.summary
      },
    },
    event: {
      async *subscribe(options) {
        signal = options.signal
        subscribed = options.types
        try {
          for (const item of events) {
            if (typeof item === "function") await item(mark, hooks, commands)
            else if (subscribed.includes(item.type)) yield item
          }
        } catch (error) {
          // The plugin handles stream failures; still surface fixture assertions to Vitest.
          consumed.reject(error)
          throw error
        } finally {
          consumed.resolve()
        }
        if (stream === "error") throw new Error("private stream error")
        if (stream === "open" && !signal.aborted) await once(signal, "abort")
      },
    },
  })
  try {
    await consumed.promise
    await setImmediate()
    await record?.(mark)
    const text = await summary({ workspaceID: scope.workspaceID })
    await check?.(summary, tools, hooks, commands)
    return { text, subscribed }
  } finally {
    await cleanup()
    assert.ok(signal.aborted)
  }
}

test("only outgoing context gets lookup references; stats retain counts, not payloads", async () => {
  const output = "private-result".repeat(60)
  const messages: {
    role: string
    content: { type: string; name: string; id: string; input?: object; result?: { type: string; value: string } }[]
  }[] = ["one", "two"].flatMap(id => [
    { role: "assistant", content: [{ type: "tool-call", name: "read", id, input: { path: "private-path" } }] },
    { role: "tool", content: [{ type: "tool-result", name: "read", id, result: { type: "text", value: output } }] },
  ])
  await fixture([], {
    check: async (summary, _, hooks) => {
      const request = { messages, system: [], sessionID: "private-session" }
      await hooks.get("context")!(request)
      assert.match(request.messages.at(-1)!.content[0]!.result!.value, /identical/)
      assert.equal(messages.at(-1)!.content[0]!.result!.value, output)
      const text = await summary({})
      assert.match(text, /적용 요청 1 · 참조 대체 1/)
      assert.doesNotMatch(text + readFileSync(file, "latin1"), /private-path|private-result/)
    },
  })
  assert.doesNotMatch((await fixture([])).text, /증분 탐색/)
})

test("spill rewrites oversized lookup output after framing is cleaned in all four request hooks", async () => {
  type Part = { type: string; name: string; id: string; input?: object; result?: { type: string; value: string } }
  type Message = { role: string; content: Part[] }
  type Request = { sessionID: string; system: object[]; messages: Message[] }
  await fixture([], {
    check: async (summary, _, hooks) => {
      const large = "g".repeat(60_000)
      const before = hooks.get("execute.before")!
      const after = hooks.get("execute.after")!
      const kinds = ["context", "compaction", "generate", "title"] as const
      let seq = 0
      for (const kind of kinds) {
        const sessionID = `ses_spill_${kind}`
        const id = `spill-call-${++seq}`
        const input = { pattern: "private-spill" }
        const toolCall = {
          sessionID, tool: "grep", input, codemode: false, agent: "worker", id, messageID: `msg-${seq}`,
        }
        await before(toolCall)
        const end = {
          ...toolCall,
          status: "completed" as const,
          result: { content: large, metadata: { status: "completed", exit: 0 } },
        }
        await after(end)
        assert.match(end.result.content, /\[Harness:v1:/)
        const messages: Message[] = [
          { role: "assistant", content: [{ type: "tool-call", name: "grep", input, id }] },
          {
            role: "tool",
            content: [{ type: "tool-result", name: "grep", id, result: { type: "text", value: end.result.content } }],
          },
        ]
        const original = structuredClone(messages)
        const request: Request = { sessionID, system: [], messages }
        await hooks.get(kind)!(request)
        assert.deepEqual(messages, original)
        const value = request.messages[1]!.content[0]!.result!.value
        assert.doesNotMatch(value, /\[Harness:v1:/)
        if (kind === "compaction") {
          assert.match(value, /\[\.\.\. tool result middle pruned \.\.\.\]/)
          assert.doesNotMatch(value, /\[Harness spill\]/)
          assert.ok(value.startsWith("g".repeat(4_096)))
        } else {
          assert.match(value, /\[Harness spill\]/)
          const path = value.match(/Full output: (.+)\n/)![1]!
          assert.ok(path.startsWith(join(root, "data", "spill") + "/"))
          const stored = readFileSync(path, "utf8")
          assert.ok(stored.startsWith(large))
          assert.doesNotMatch(stored, /\[Harness:v1:/)
        }
      }

      const sessionID = "ses_spill_order"
      const input = { pattern: "duplicate" }
      const calls = ["order-a", "order-b"]
      const orderMessages: Message[] = [
        { role: "assistant", content: calls.map(id => ({ type: "tool-call", name: "grep", input, id })) },
        ...calls.map(id => ({
          role: "tool",
          content: [{ type: "tool-result", name: "grep", id, result: { type: "text", value: large } }],
        })),
      ]
      const order: Request = { sessionID, system: [], messages: orderMessages }
      await hooks.get("context")!(order)
      const first = order.messages[1]!.content[0]!.result!.value!
      const second = order.messages[2]!.content[0]!.result!.value!
      assert.match(first, /\[Harness spill\]/)
      assert.match(second, /identical visible output/)
      assert.doesNotMatch(second, /\[Harness spill\]/)
      assert.ok(readFileSync(first.match(/Full output: (.+)\n/)![1]!, "utf8").startsWith(large))
      const text = await summary({})
      assert.match(text, /툴 출력 spill[\s\S]*?적용 요청 5 · 대체 5/)
      assert.match(text, /압축 요청 도구 결과 prune[\s\S]*?적용 요청 1 · 대체 1/)
      assert.match(text, /증분 탐색[\s\S]*?참조 대체 1/)
    },
  })
})

test("tool-result pruner applies only to compaction summary requests", async () => {
  type Part = {
    type: string
    id?: string
    name?: string
    text?: string
    result?: { type: string; value: unknown }
  }
  type Message = { role: string; content: Part[] }
  const messages = (): Message[] => [
    { role: "user", content: [{ type: "text", text: "request" }] },
    {
      role: "tool",
      content: [{ type: "tool-result", id: "prune-call", name: "grep", result: { type: "text", value: "p".repeat(10_000) } }],
    },
  ]
  await fixture([], {
    check: async (summary, _, hooks) => {
      for (const kind of ["context", "generate", "title"] as const) {
        const request = { sessionID: `ses_prune_${kind}`, system: [], messages: messages() }
        await hooks.get(kind)!(request)
        assert.equal(request.messages[1]!.content[0]!.result!.value, "p".repeat(10_000))
      }
      const request = { sessionID: "ses_prune_compaction", system: [], messages: messages() }
      await hooks.get("compaction")!(request)
      assert.equal(
        request.messages[1]!.content[0]!.result!.value,
        "p".repeat(4_096) + "\n\n[... tool result middle pruned ...]\n\n" + "p".repeat(1_024),
      )
      const text = await summary({})
      assert.match(text, /압축 요청 도구 결과 prune[\s\S]*?적용 요청 1 · 대체 1 · 본문 절감 4841 코드 포인트/)
    },
  })
})

test("registered tools use the clone parent, respect denials and keep public metric labels", async () => {
  const plan = "test.md",
    plans = join(temp, ".agent/plans")
  mkdirSync(plans, { recursive: true })
  writeFileSync(join(plans, plan), "# Test\n")
  const ctx = { sessionID: "session", agent: "orchestrator", messageID: "msg", id: "call" }
  const requests: string[][] = []
  const permission = {
    async assert(request: Permission) {
      requests.push([request.agent, request.action, ...request.resources])
      if (request.agent === "worker") throw new Error("Denied")
    },
  }
  const names = [
    "harness_checkpoint",
    "harness_worktree",
    "harness_repos",
    "harness_status",
    "harness_diff",
    "harness_changes",
  ]
  const { text } = await fixture(
    names.flatMap((name, i) => {
      const call = { assistantMessageID: "msg", id: name }
      return [
        event("tool.input.started", i * 3, { ...call, name }),
        event("tool.called", i * 3 + 1, call),
        event("tool.success", i * 3 + 2, call),
      ]
    }),
    {
      permission,
      check: async (_, tools) => {
        assert.deepEqual([...tools.keys()].sort(), [...names, "harness_outcome", "harness_solo"].sort())
        for (const name of names) assert.deepEqual(tools.get(name)!.options, { codemode: false, permission: name })
        const checkpoint = tools.get("harness_checkpoint")!
        const save = { action: "save", plan, rev: 0, task: "task", next: "next" }
        const worker = { ...ctx, agent: "worker" }
        await assert.rejects(checkpoint.execute(save, worker), /Denied/)
        await assert.rejects(tools.get("harness_worktree")!.execute({ action: "list", repo: "app" }, worker), /Denied/)
        assert.equal(readFileSync(join(plans, plan), "utf8"), "# Test\n")
        assert.equal(JSON.parse((await checkpoint.execute(save, ctx)).content).rev, 1)
        assert.deepEqual(requests, [
          ["worker", "harness_checkpoint", `save ${join(plans, plan)}`],
          ["worker", "harness_worktree", `list ${join(temp, "app")}`],
          ["orchestrator", "harness_checkpoint", `save ${join(plans, plan)}`],
        ])
      },
    },
  )
  // The report only ranks the top three; check every stored label as well.
  assert.equal(names.filter(name => text.includes(`${name} ·`)).length, 3)
  assert.deepEqual(
    rows("SELECT DISTINCT label FROM samples WHERE kind='tool'")
      .map(r => r.label)
      .sort(),
    [...names].sort(),
  )
})

test("navigation guards confine inputs and cap AST searches through the host hook", async () => {
  await fixture([], {
    check: async (_, tools, hooks) => {
      const before = hooks.get("execute.before")!
      const source = join(root, "example.ts")
      writeFileSync(source, "export const x = 1")
      symlinkSync(source, join(root, "link.ts"))
      const symbols = (file_path: string) => before({ tool: "codenav_lsp_document_symbols", input: { file_path } })
      await symbols(source)
      for (const path of [join(root, "link.ts"), join(root, "package.json"), "example.ts"])
        assert.throws(() => symbols(path), /absolute source path/)
      const search = {
        tool: "astgrep_find_code",
        input: { language: "typescript", project_folder: root, max_results: 999 },
      }
      await before(search)
      assert.equal(search.input.max_results, 50)
      for (const project_folder of [join(temp, ".."), process.cwd(), "--update-all"])
        assert.throws(() => before({ ...search, input: { ...search.input, project_folder } }), /absolute source path/)
    },
  })
})

test("registered hooks deliver guard alerts to direct results and errors and reset on lead prompts", async () => {
  await fixture([], {
    check: async (_, tools, hooks) => {
      const call = { sessionID: "session", agent: "lead", messageID: "msg", codemode: false }
      async function fail(error: boolean) {
        const start = {
          ...call,
          id: `call-${++seq}`,
          tool: error ? "read" : "shell",
          input: error ? { path: "missing" } : { command: "test" },
        }
        await hooks.get("execute.before")!(start)
        const end = error
          ? { ...start, status: "error", error: new ToolError({ message: "missing" }) }
          : { ...start, status: "completed", result: { content: "failed", metadata: { status: "completed", exit: 2 } } }
        await hooks.get("execute.after")!(end)
        return "error" in end ? end.error.message : end.result.content
      }
      for (const error of [false, true]) {
        const original = error ? "missing" : "failed"
        assert.equal(await fail(error), original)
        assert.match(await fail(error), /GUARD: Repeated failure/)
        const stop = await fail(error)
        assert.match(stop, /GUARD: Stop this approach.*Tell the user.*evidence/)
        assert.doesNotMatch(stop, /RESULT|parent/)
        await hooks.get("prompt")!({ sessionID: call.sessionID })
        assert.equal(await fail(error), original)
      }
      call.agent = "worker"
      await fail(true)
      await fail(true)
      const stop = await fail(true)
      assert.match(stop, /Return RESULT.*GUARD: repeated failure/)
      assert.doesNotMatch(stop, /Tell the user/)
    },
  })
})

function delegation(agent: string, sessionID?: string, caller = "lead") {
  return {
    tool: "subagent",
    agent: caller,
    sessionID: "ses_parent",
    messageID: "msg",
    codemode: false,
    id: `call-${++seq}`,
    input: Object.freeze({ agent, prompt: "TASK A", sessionID, description: "test" }),
  }
}

test("only current, definite cross-class subagent switches are refused; promotions and failed reads pass", async () => {
  let agent: string | undefined = "worker-lite",
    reads = 0
  const host = {
    async get({ sessionID }: SessionInput) {
      reads++
      if (sessionID === "ses_absent") throw new Error("private failure")
      return {
        id: sessionID,
        parentID: sessionID === "ses_unrelated" ? "ses_other" : "ses_parent",
        agent,
        time: { busy: 42 },
      }
    },
  }
  for (const caller of ["lead", "solo", "orchestrator"])
    await fixture([], {
      host,
      check: async (_, tools, hooks) => {
        const before = hooks.get("execute.before")!
        const resume = async (to: string, id = "ses_child") => {
          const start = reads
          try {
            await before(delegation(to, id, caller))
          } finally {
            assert.equal(reads - start, 1)
          }
        }
        const refuse = async (to: string) =>
          assert.rejects(resume(to), e => e instanceof ToolError && /separate/.test(e.message))
        agent = "worker-lite"
        await resume("worker-hard")
        await refuse("qa")
        await refuse("reviewer")
        agent = "reviewer"
        await resume("reviewer")
        await refuse("worker-lite")
        await refuse("qa")
        agent = "qa"
        await refuse("reviewer")
        await refuse("worker-hard")
        await resume("worker", "ses_absent")
        await resume("worker", "ses_unrelated")
        agent = "scout"
        await resume("worker")
        agent = undefined
        await resume("worker")
        const start = reads
        await before(delegation("worker", "ses_child", "qa"))
        await before({ ...delegation("worker", "ses_child"), tool: "read" })
        await before(delegation("scout", "ses_child", caller))
        await before(delegation("worker", "", caller))
        assert.equal(reads, start)
      },
    })
  await fixture([], {
    host: { hook: undefined },
    check: async (_, tools, hooks) => {
      await hooks.get("execute.before")!(delegation("qa", "ses_child"))
    },
  })
})

test("reload releases an in-flight delegation lookup even when the host ignores cancellation", async () => {
  let pending!: Promise<void>, signal!: AbortSignal
  const host = {
    get(_: SessionInput, options: { signal: AbortSignal }) {
      signal = options.signal
      return new Promise<never>(() => {})
    },
  }
  await fixture([], {
    host,
    check: async (_, tools, hooks) => {
      pending = hooks.get("execute.before")!(delegation("qa", "ses_child"))
      assert.equal(signal.aborted, false)
    },
  })
  assert.equal(signal.aborted, true)
  await pending
})

test("the built TUI command makes only one location-scoped read RPC", async () => {
  assert.equal(server.id, "vharness")
  const requests: unknown[][] = []
  let command!: Shortcut, message!: string
  await fixture([event("execution.failed", 10)], {
    check: async summary => {
      const client = OpenCode.make({
        baseUrl: "http://fixture.invalid",
        fetch: async (url, init) => {
          if (!(url instanceof URL) || typeof init?.body !== "string") throw new Error("Expected URL and JSON body")
          requests.push([url.pathname, url.searchParams.get("location[directory]"), JSON.parse(init.body)])
          return Response.json({ output: await summary({}) })
        },
      })
      tui.setup({
        client,
        location: { directory: location.directory },
        keymap: {
          layer(factory) {
            command = factory().commands[0]
          },
        },
        ui: {
          dialog: {
            async alert(options) {
              message = options.message
            },
          },
        },
      })
      assert.equal(command.slash.name, "harness-stats")
      await command.run()
    },
  })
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
    session("root"),
    session("coordinator", "root"),
    session("task", "coordinator"),
    session("direct", "coordinator"),
    session("parallel", "root"),
    ...step("root", "lead", 1, 0.01),
    ...step("coordinator", "orchestrator", 3, 0.02),
    ...step("task", "worker-lite", 5, 0),
    ...step("parallel", "worker", 7, 0.25),
    ...step("direct", "worker-hard", 9, 0.5, "xhigh"),
    switchAgent("task", "worker-lite", "worker", 11),
    ...step("task", "worker", 12, 0.03, "medium", "failed"),
    switchAgent("task", "worker", "worker-hard", 14),
    ...step("task", "worker-hard", 15, 0.04, "xhigh"),
    switchAgent("parallel", "worker", "qa", 17),
  ]
  const { text } = await fixture(events)
  assert.match(text, /트리 1개 \/ 세션 5개 \/ 단계 7건/)
  assert.match(text, /합계 \$0\.85 · 토큰 140 \(캐시 28\/7\)/)
  assert.match(text, /입력 70 · 출력 21 · 추론 14/)
  assert.match(text, /lite → worker 1건 · worker → hard 1건/)
  assert.match(
    text,
    /승급 세션 단계별 비용·토큰\nworker-lite · \$0 · 토큰 20 .*\nworker · \$0\.03 .*\nworker-hard · \$0\.04 /,
  )
  assert.match(text, /worker-hard · \$0\.54 · 토큰 40/)
  assert.match(text, /openai\/gpt-5#medium · \$0\.31 · 토큰 100/)
  assert.match(text, /openai\/gpt-5#xhigh · \$0\.54 · 토큰 40/)
  assert.ok(text.includes(`${shortID("root")}/${shortID("task")} · $0.07 · 토큰 60`))
  assert.ok(text.includes(`${shortID("root")} · $0.85 · 토큰 140`))
  assert.equal((await fixture(events)).text, text)
  assert.doesNotMatch((await fixture([], { scope: { ...location, workspaceID: "different" } })).text, /토큰 140/)
})

test("compaction pairs adjacent same-session input including cache once without charging extra steps", async () => {
  const id = "ses_private"
  const before = step(id, "solo", 10, 0.25)
  const after = step(id, "solo", 20, 0.5)
  after[1].data.tokens!.input = 2
  const started = event("compaction.started", 12, { sessionID: id })
  const ended = event("compaction.ended", 18, { sessionID: id })
  for (const field of ["text", "native", "tokens", "cost"])
    Object.defineProperty(ended.data, field, {
      get() {
        throw new Error("private-summary")
      },
    })
  const events = [
    session(id),
    ...before,
    started,
    ...step(id, "compaction", 13, 0),
    ...step("other", "worker", 15, 0),
    ended,
    ...after,
  ]
  const partial = await fixture([ended])
  assert.match(partial.text, /압축 1건 · 비교 가능 0건\n평균 입력\(캐시 포함\) · 전 — → 후 —/)
  const [{ text }] = await Promise.all([fixture(events), fixture(events)])
  assert.match(text, /압축 1건 · 비교 가능 1건\n평균 입력\(캐시 포함\) · 전 15 → 후 7/)
  assert.match(text, /합계 \$0\.75 · 토큰 72 /)
  assert.equal(rows("SELECT * FROM usage_events").length, 4)
  assert.equal(rows("SELECT * FROM compactions").length, 1)
  assert.doesNotMatch(readFileSync(file, "latin1") + text, /private|누락되었을/)
  assert.equal((await fixture([ended])).text, text)
  assert.doesNotMatch((await fixture([], { scope: { ...location, workspaceID: "elsewhere" } })).text, /압축/)
  await fixture(Array.from({ length: 128 }, (_, i) => session(`new-${i}`, undefined, 500 + i)))
  assert.deepEqual(rows("SELECT * FROM compactions"), [])
})

test("failed, unpaired, consecutive and interrupted compaction windows never borrow more distant steps", async () => {
  const start = () => event("compaction.started", 12)
  const end = () => event("compaction.ended", 14)
  const work = (at: number, variant?: string) => step("private-session", "solo", at, 0, variant)
  const missing = work(16)
  delete missing[1].data.tokens
  const changed = work(16)
  changed[0].data.model!.id = "other"
  const events = [
    ...work(10),
    start(),
    event("compaction.failed", 14),
    ...work(16),
    ...work(10),
    start(),
    end(),
    ...changed,
    ...work(20),
    ...work(10),
    start(),
    end(),
    ...work(16, "high"),
    ...work(10),
    start(),
    end(),
    ...missing,
    ...work(20),
    ...work(10),
    start(),
    end(),
    start(),
    end(),
    ...work(16),
    ...work(10),
    start(),
    end(),
    ...work(13),
    ...work(20),
    ...work(10),
    start(),
    end(),
    ...step("private-session", "solo", 16, 0, "medium", "failed"),
    ...work(20),
    ...work(10),
    start(),
    end(),
  ]
  await fixture(events)
  const { text } = await fixture(work(20))
  assert.match(text, /압축 8건 · 비교 가능 0건/)
})

test("only confirmed worker and Solo final reasons are frozen, scoped and reported separately", async () => {
  const root = "ses_parent",
    a = "ses_first",
    b = "ses_second"
  const { text } = await fixture(
    [session(root), session(a, root), session(b, root), ...step(a, "worker", 1, 0), ...step(b, "worker", 3, 0)],
    {
      permission: { async assert() {} },
      record: async mark => {
        for (const status of ["success", "rework"])
          assert.equal(await mark("lead", root, a, status, { reason: "implementation" }), false)
        assert.equal(await mark("lead", root, a, "failed", { reason: "private-error" }), false)
        assert.ok(await mark("lead", root, a, "failed", { reason: "implementation" }))
        assert.ok(await mark("solo", root, a, "failed", { reason: "environment" }))
        assert.ok(await mark("lead", root, b, "blocked"))
        assert.ok(await mark("lead", root, b, "blocked", { reason: "permission" }))
      },
      check: async (_, tools) => {
        const tool = tools.get("harness_solo")!
        for (const item of [tool, tools.get("harness_outcome")!]) assert.match(item.description, /Optional reason/)
        assert.match(tools.get("harness_repos")!.description, /Optional inventory/)
        const ctx = { sessionID: root, agent: "solo", messageID: "msg", id: "call" }
        const run = (await tool.execute({ action: "start" }, ctx)).content.slice(5)
        for (const input of [
          { action: "success", run, reason: "verification" },
          { action: "failed", run, reason: "private" },
        ])
          assert.match((await tool.execute(input, ctx)).content, /Skipped/)
        assert.equal((await tool.execute({ action: "blocked", run, reason: "provider" }, ctx)).content, "Recorded.")
        assert.match((await tool.execute({ action: "blocked", run, reason: "permission" }, ctx)).content, /Skipped/)
      },
    },
  )
  assert.match(text, /실패 사유\(보고\): 구현 1\n차단 사유\(보고\): 미상 1/)
  const current = (await fixture([])).text
  assert.match(current, /Solo 직접 작업[^\n]*\n[^\n]*\n차단 사유\(보고\): 모델·서비스 1/)
  assert.equal(rows("SELECT * FROM failure_causes").length, 2)
  assert.doesNotMatch(readFileSync(file, "latin1") + current, /private|환경·의존성|권한 1/)
  await fixture(Array.from({ length: 128 }, (_, i) => session(`new-${i}`, undefined, 500 + i)))
  assert.deepEqual(rows("SELECT * FROM failure_causes"), [])
})

test("direct Solo runs are separate, session-bound, measured with direct scouts and pruned with the tree", async () => {
  const root = "ses_private_solo",
    scout = "ses_private_scout",
    other = "ses_private_other"
  let now = 100
  vi.spyOn(Date, "now").mockImplementation(() => now)
  const ctx = { agent: "solo", sessionID: root, messageID: "private-message", id: "private-call" }
  const permission = {
    async assert(request: Permission) {
      assert.equal(request.action, "harness_solo")
      assert.equal(request.agent, "solo")
    },
  }
  let run!: string
  await fixture([session(root), session(scout, root), session(other)], {
    permission,
    check: async (_, tools) => {
      const tool = tools.get("harness_solo")!
      assert.deepEqual(tool.options, { codemode: false, permission: "harness_solo" })
      for (const agent of ["lead", "worker", "reviewer", "orchestrator"])
        assert.match((await tool.execute({ action: "start" }, { ...ctx, agent })).content, /Skipped/)
      for (const input of [{ action: "start", reviews: [] }, { action: "start", note: "private" }, { action: "pass" }])
        assert.match((await tool.execute(input, ctx)).content, /Skipped/)
      assert.match((await tool.execute({ action: "start" }, { ...ctx, sessionID: scout })).content, /Skipped/)
      const result = await tool.execute({ action: "start" }, ctx)
      assert.match(result.content, /^Run: [a-f0-9]{16}$/)
      run = result.content.slice(5)
      assert.match((await tool.execute({ action: "start" }, ctx)).content, /Skipped/)
    },
  })
  now = 200
  const events = [
    ...step(root, "solo", 90, 0),
    ...step(root, "solo", 110, 0),
    ...step(scout, "scout", 120, 0),
    session("nested", scout),
    ...step("nested", "scout", 125, 0),
    ...step(other, "solo", 130, 0),
    ...step(root, "lead", 135, 0),
    ...step(root, "solo", 140, 0),
    ...step(root, "solo", 200, 0),
  ]
  await fixture(events, {
    permission,
    check: async (_, tools) => {
      const tool = tools.get("harness_solo")!
      const final = { action: "success", run, reviews: ["inconclusive", "changes_required", "pass"] }
      assert.match((await tool.execute(final, { ...ctx, sessionID: other })).content, /Skipped/)
      for (const reviews of [["private"], "pass", Array(101).fill("pass")])
        assert.match((await tool.execute({ ...final, reviews }, ctx)).content, /Skipped/)
      assert.equal((await tool.execute(final, ctx)).content, "Recorded.")
      assert.match((await tool.execute({ action: "failed", run }, ctx)).content, /Skipped/)
      now = 210
      const second = await tool.execute({ action: "start" }, { ...ctx, messageID: "second" })
      now = 240
      assert.equal(
        (await tool.execute({ action: "failed", run: second.content.slice(5), reviews: [] }, ctx)).content,
        "Recorded.",
      )
    },
  })
  const { text } = await fixture([...events, ...step(root, "solo", 220, 0)])
  assert.match(text, /Solo 직접 작업 · 자체 보고 2건\n성공률 50\.0% \(1\/2\)/)
  assert.match(text, /리뷰 반려율 50\.0% \(1\/2\) · 통과 1 · 보류 1/)
  assert.match(text, /Scout 관측 1건 · 평균 Solo 32 \+ Scout 16 · 100ms/)
  assert.match(text, /Scout 미관측 1건 · 평균 Solo 16 \+ Scout 0 · 30ms/)
  assert.doesNotMatch(text, /작업 품질|private/)
  assert.equal(rows("SELECT * FROM task_owners").length, 0)
  assert.doesNotMatch(readFileSync(file, "latin1"), /private/)
  assert.doesNotMatch((await fixture([], { scope: { ...location, workspaceID: "elsewhere" } })).text, /Solo 직접/)
  await fixture(Array.from({ length: 128 }, (_, i) => session(`new-${i}`, undefined, 500 + i)))
  for (const table of ["solo_tasks", "step_times"]) assert.equal(rows(`SELECT * FROM ${table}`).length, 0)
})

test("unavailable, superseded and partially observed Solo runs never imply zero-cost success", async () => {
  let now = 100
  vi.spyOn(Date, "now").mockImplementation(() => now)
  const ctx = { sessionID: "ses_solo", agent: "solo", messageID: "msg", id: "call" }
  const start = { action: "start" }
  await fixture([session(ctx.sessionID)], {
    permission: {
      async assert() {
        throw new Error("Denied")
      },
    },
    check: async (_, tools) => assert.rejects(tools.get("harness_solo")!.execute(start, ctx), /Denied/),
  })
  await fixture([], {
    permission: { async assert() {} },
    check: async (_, tools) => {
      const tool = tools.get("harness_solo")!
      const a = (await tool.execute(start, ctx)).content.slice(5)
      now = 120
      const b = (await tool.execute(start, { ...ctx, messageID: "next" })).content.slice(5)
      now = 150
      assert.match((await tool.execute({ action: "success", run: a }, ctx)).content, /Skipped/)
      assert.equal((await tool.execute({ action: "blocked", run: b }, ctx)).content, "Recorded.")
    },
  })
  const { text } = await fixture([step(ctx.sessionID, "solo", 130, 0)[1]])
  assert.match(text, /성공률 — \(0\/0\) · 실패 0 · 차단 1 · 미판정 1/)
  assert.match(text, /리뷰 정보 미상 1건/)
  assert.match(text, /비교 제외 2건/)
})

test("rework timing uses the original mark and paired step starts across handoffs, replay and upgrade", async () => {
  const lead = "ses_lead",
    worker = "ses_worker",
    next = "ses_next"
  let now = 100
  vi.spyOn(Date, "now").mockImplementation(() => now)
  const before = step(worker, "worker", 90, 0)
  before[1].created = 105
  const after = step(next, "worker-hard", 115, 0)
  const events = [session(lead), session(worker, lead), session(next, lead), ...before]
  const initial = await fixture(events, {
    record: async mark => {
      assert.ok(await mark("lead", lead, worker, "rework"))
      assert.ok(await mark("lead", lead, worker, "escalated", { next_session_id: next }))
    },
  })
  assert.match(initial.text, /첫 수정 요청 이후 토큰 — .*집계 0\/1건/)
  assert.match(initial.text, /수정 1회 · 이후 —/)
  now = 130
  const partial = await fixture([after[1], ...step(worker, "worker", 110, 0)], {
    record: async mark => {
      assert.ok(await mark("lead", lead, worker, "rework"))
    },
  })
  assert.equal(rows("SELECT created FROM rework_times")[0]!.created, 100)
  const { text } = await fixture([...after, ...after])
  assert.match(partial.text, /첫 수정 요청 이후 토큰 20 /)
  assert.match(text, /첫 수정 요청 이후 토큰 40 \(캐시 포함\) · 집계 1\/1건/)
  assert.match(text, /경과 26ms · 단계 합 17ms · 수정 1회 · 이후 40/)
  const db = new DatabaseSync(file)
  try {
    db.exec("DROP TABLE rework_times; DROP TABLE step_times; DROP TABLE solo_tasks")
  } finally {
    db.close()
  }
  const upgraded = await fixture(step(next, "worker-hard", 140, 0))
  assert.match(upgraded.text, /첫 수정 요청 이후 토큰 — .*집계 0\/1건/)
  assert.match(upgraded.text, /단계 합 1ms\* · 수정 1회 · 이후 —/)
  assert.match(upgraded.text, /합계 \$0 · 토큰 80 /)
  assert.deepEqual(rows("PRAGMA foreign_key_check"), [])
})

test("labels require role and lineage, deduplicate rounds and attribute quality to the first model", async () => {
  const lead = "ses_private_lead",
    parent = "ses_private_coord",
    task = "ses_private_first"
  const qa = "ses_private_qa",
    review = "ses_private_review"
  const events = [
    session(lead),
    session(parent, lead),
    session(task, parent),
    session(qa, parent),
    session(review, parent),
    ...step(task, "worker-lite", 1, 0, "low"),
    switchAgent(task, "worker-lite", "worker-hard", 3),
    ...step(task, "worker-hard", 4, 1, "xhigh"),
    session("ses_private_second", lead),
    ...step("ses_private_second", "worker", 6, 0.5),
    session("ses_private_third", lead),
    ...step("ses_private_third", "worker", 8, 0.4),
    session("ses_private_open", lead),
    step("ses_private_open", "worker", 10, 0.2)[0],
    session("ses_other"),
    session("ses_foreign", "ses_other"),
  ]
  const { text } = await fixture(events, {
    record: async mark => {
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
    },
  })
  assert.match(text, /라벨 수집률 75\.0% \(3\/4\) · 미판정 1 · 차단 1/)
  assert.match(text, /성공률 50\.0% \(1\/2\) · 재작업률 33\.3% \(1\/3\)/)
  assert.match(text, /리뷰 반려율 50\.0% \(1\/2\) · 판정 보류 1/)
  assert.match(text, /QA 통과 1 · 실패 1 · 미검증 0/)
  assert.match(text, /openai\/gpt-5#low · 수집 100\.0% \(1\/1\) · 성공 100\.0%/)
  assert.match(text, /단계 건너뛰기 lite → hard 1건/)
  assert.doesNotMatch(text, /worker-hard · 수집/)
  assert.equal((await fixture([])).text, persisted(text))
  assert.doesNotMatch(readFileSync(file, "latin1") + text, /private/)
  const other = await fixture([], {
    scope: { ...location, workspaceID: "other" },
    record: async mark => {
      assert.equal(await mark("lead", lead, task, "success"), false)
    },
  })
  assert.doesNotMatch(other.text, /작업 품질/)
})

function labels(tools: Tools) {
  const tool = tools.get("harness_outcome")!
  return async (
    agent: string,
    sessionID: string,
    task_id: string,
    status: string,
    messageID: string | undefined,
    extra = {},
  ) => {
    const result = await tool.execute(
      { task_id, status, ...extra },
      { agent, sessionID, messageID, id: `call-${++seq}` },
    )
    return result.content
  }
}

test("automatic rounds use the original task, kind and actor message across subscribers and reload", async () => {
  const lead = "ses_lead",
    qa = "ses_qa",
    review = "ses_reviewer",
    a = "ses_a",
    b = "ses_b"
  const events = [
    session(lead),
    session(qa, lead),
    session(review, lead),
    session(a, lead),
    ...step(a, "worker", 1, 0),
    session(b, lead),
    ...step(b, "worker-hard", 3, 0),
  ]
  await fixture(events, {
    check: async (_, tools) => {
      const { description, input } = tools.get("harness_outcome")!
      assert.match(description, /Omitted rounds are assigned/)
      assert.doesNotMatch(description, /\bqa\b|verified|unverified/i)
      assert.deepEqual(
        [...input.properties.status!.enum!].sort(),
        ["success", "failed", "blocked", "rework", "escalated", "pass", "changes_required", "inconclusive"].sort(),
      )
      assert.doesNotMatch(input.properties.round!.description!, /\bqa\b/i)
      assert.deepEqual(input.required, ["task_id", "status"])
      const label = labels(tools)
      assert.equal(await label("reviewer", review, a, "inconclusive", "old", { round: 3 }), "Recorded.")
      assert.equal(await label("qa", qa, a, "failed", "old", { round: 1 }), "Recorded.")
    },
  })
  // Simulate a pre-AUTO database; no runs can be inferred for old marks.
  const old = new DatabaseSync(file)
  try {
    old.exec("DROP TABLE task_runs")
  } finally {
    old.close()
  }
  const reviewBoth = (label: ReturnType<typeof labels>) =>
    Promise.all([a, b].map(task => label("reviewer", review, task, "changes_required", "private-message")))
  await fixture(events, {
    check: async (_, tools) => {
      const label = labels(tools)
      await fixture(events, {
        check: async (_, other) => {
          const parallel = labels(other)
          assert.deepEqual(await Promise.all([reviewBoth(label), reviewBoth(parallel)]), [
            ["Recorded.", "Recorded."],
            ["Recorded.", "Recorded."],
          ])
          const rework = (send: ReturnType<typeof labels>, msg: string) => send("lead", lead, a, "rework", msg)
          assert.deepEqual(
            await Promise.all([rework(label, "msg1"), rework(parallel, "msg1"), rework(parallel, "msg2")]),
            ["Recorded.", "Recorded.", "Recorded."],
          )
        },
      })
    },
  })
  await fixture([], {
    check: async (_, tools) => {
      const label = labels(tools)
      assert.deepEqual(await reviewBoth(label), ["Recorded.", "Recorded."])
      assert.equal(await label("reviewer", review, a, "pass", "private-message"), "Skipped: round already labeled.")
      assert.equal(await label("reviewer", review, a, "pass", "resumed"), "Recorded.")
      // A repeated verdict in a different message is a new round, not a retry heuristic.
      assert.equal(await label("reviewer", review, a, "pass", "recheck"), "Recorded.")
      assert.equal(await label("reviewer", review, a, "pass", "recheck"), "Recorded.")
      assert.equal(await label("reviewer", review, a, "pass", "explicit", { round: 5 }), "Recorded.")
      assert.equal(await label("qa", qa, a, "verified", "resumed"), "Recorded.")
      assert.equal(await label("qa", qa, a, "verified", "resumed", { round: 5 }), "Recorded.")
      assert.equal(await label("qa", qa, a, "verified", "another"), "Recorded.")
      assert.equal(await label("qa", qa, b, "failed", "explicit", { round: 2 }), "Recorded.")
      assert.equal(await label("qa", qa, b, "failed", "explicit"), "Recorded.")
      assert.equal(await label("qa", qa, b, "verified", "later"), "Recorded.")
      assert.equal(await label("qa", qa, a, "verified", undefined), "Skipped: missing message ID.")
      assert.equal(await label("lead", lead, a, "success", "final", { round: 2 }), "Skipped: invalid input or role.")
      assert.equal(
        await label("lead", lead, a, "escalated", "next", { round: 2, next_session_id: b }),
        "Skipped: invalid input or role.",
      )
      assert.equal(await label("lead", lead, a, "success", "final"), "Recorded.")
      assert.equal(await label("lead", lead, a, "failed", "other"), "Skipped: round already labeled.")
    },
  })
  const marks = rows<{ task: string; kind: string; round: number }>("SELECT * FROM task_marks ORDER BY round")
  const rounds = (id: string, kind: string) =>
    marks.filter(m => m.task.startsWith(shortID(id)) && m.kind === kind).map(m => m.round)
  assert.deepEqual(rounds(a, "reviewer"), [3, 4, 5, 6])
  assert.deepEqual(rounds(b, "reviewer"), [1])
  assert.deepEqual(rounds(a, "qa"), [1, 2, 5, 6])
  assert.deepEqual(rounds(b, "qa"), [2, 3])
  assert.deepEqual(rounds(a, "rework"), [1, 2])
  assert.deepEqual(rounds(a, "lead"), [1])
  assert.doesNotMatch(readFileSync(file, "latin1"), /private-message|ses_lead|ses_qa|ses_reviewer/)
  assert.ok(rows<{ run: string }>("SELECT run FROM task_runs").every(({ run }) => /^[a-f0-9]{64}$/.test(run)))
  await fixture(Array.from({ length: 128 }, (_, i) => session(`root-${i}`, undefined, 100 + i)))
  assert.deepEqual(rows("SELECT * FROM task_runs"), [])
  assert.deepEqual(rows("PRAGMA foreign_key_check"), [])
})

test("an unavailable run write rolls back the mark and never asks for a retry", async () => {
  const events = [session("ses_lead"), session("ses_a", "ses_lead"), ...step("ses_a", "worker", 1, 0)]
  await fixture(events, {
    check: async (_, tools) => {
      const db = new DatabaseSync(file)
      try {
        db.exec("CREATE TRIGGER fault BEFORE INSERT ON task_runs BEGIN SELECT RAISE(ABORT,'private-error'); END")
        assert.equal(await labels(tools)("lead", "ses_lead", "ses_a", "rework", "msg"), "Skipped: unavailable.")
        assert.deepEqual(rows("SELECT * FROM task_marks"), [])
      } finally {
        db.close()
      }
    },
  })
})

test("new delegations, labels and finals make no session lookups or extra announcements", async () => {
  const lead = "ses_lead",
    a = "ses_first",
    next = "ses_promoted"
  const events = [
    session(lead),
    session("ses_qa", lead),
    session("ses_review", lead),
    session(a, lead),
    ...step(a, "worker", 1, 0),
    session(next, lead),
    ...step(next, "worker-hard", 3, 0),
    session("ses_open", lead),
    ...step("ses_open", "worker", 5, 0),
  ]
  let reads = 0
  const host = {
    async get() {
      reads++
    },
    async list() {
      reads++
    },
  }
  await fixture(events, {
    host,
    check: async (_, tools, hooks) => {
      for (const agent of ["worker-lite", "worker", "worker-hard", "qa", "reviewer"]) {
        const call = delegation(agent)
        await hooks.get("execute.before")!(call)
        const end = { ...call, status: "completed", result: { content: "Started" } }
        await hooks.get("execute.after")!(end)
        assert.equal(end.result.content, "Started")
      }
      const label = labels(tools)
      assert.equal(await label("lead", lead, "ses_missing", "success", "msg"), "Skipped: unknown or non-original task.")
      assert.equal(await label("lead", "ses_other", a, "success", "msg"), "Skipped: wrong parent.")
      assert.equal(await label("lead", lead, a, "escalated", "msg", { next_session_id: next }), "Recorded.")
      assert.equal(await label("lead", lead, a, "rework", "msg"), "Recorded.")
      assert.equal(await label("qa", "ses_qa", a, "failed", "msg"), "Recorded.")
      assert.equal(await label("reviewer", "ses_review", a, "pass", "msg"), "Recorded.")
      assert.equal(await label("lead", lead, a, "success", "final"), "Recorded.")
      assert.equal(reads, 0)
    },
  })
})

test("solo finalizes its orchestrated workers once, sharing the final slot with lead", async () => {
  const solo = "ses_solo",
    task = "ses_worker"
  await fixture([session(solo), session("ses_orch", solo), session(task, "ses_orch"), ...step(task, "worker", 1, 0)], {
    check: async (_, tools) => {
      const label = labels(tools)
      assert.equal(await label("solo", "ses_other", task, "success", "msg"), "Skipped: wrong parent.")
      assert.equal(await label("solo", solo, task, "rework", "msg"), "Skipped: invalid input or role.")
      assert.equal(await label("solo", solo, task, "success", "msg"), "Recorded.")
      assert.equal(await label("lead", solo, task, "failed", "next"), "Skipped: round already labeled.")
    },
  })
})

test("only explicit new-session promotions merge tasks, including across reload", async () => {
  const lead = "ses_lead",
    first = "ses_lite",
    next = "ses_worker",
    last = "ses_hard"
  const events = [
    session(lead),
    session(first, lead),
    session(next, lead),
    session(last, lead),
    ...step(first, "worker-lite", 1, 0),
    ...step(next, "worker", 3, 0.2),
    ...step(last, "worker-hard", 5, 0.4),
    session("ses_outside", "ses_other"),
    ...step("ses_outside", "worker", 7, 0.1),
  ]
  const initial = await fixture(events)
  assert.match(initial.text, /미판정 4/)
  assert.match(initial.text, /lite → worker 0건 · worker → hard 0건/)
  const { text } = await fixture([], {
    record: async mark => {
      const link = (next_session_id: string) => mark("lead", lead, first, "escalated", { next_session_id })
      assert.equal(await link("ses_outside"), false)
      assert.equal(await link(first), false)
      assert.equal(await link(next), true)
      assert.equal(await link(next), true)
      assert.equal(await link(last), true)
      assert.equal(await mark("lead", lead, last, "success"), false)
      assert.equal(await mark("lead", lead, first, "success"), true)
    },
  })
  assert.match(text, /최초 담당 기준 2건/)
  assert.match(text, /lite → worker 1건 · worker → hard 1건/)
  assert.match(
    text,
    /승급 세션 단계별 비용·토큰\nworker-lite · \$0 · 토큰 20 .*\nworker · \$0\.2 .*\nworker-hard · \$0\.4 /,
  )
  assert.match(text, /합계 \$0\.7 · 토큰 80/)
  assert.equal((await fixture([])).text, persisted(text))
})

function profileSection(text: string) {
  return text.split("\n\n").find(section => section.startsWith("품질 · 프로필별"))!
}

const leadID = "ses_private_lead",
  reviewerID = "ses_private_reviewer"
function assignments(...ids: string[]) {
  return [
    session(leadID),
    session(reviewerID, leadID),
    ...ids.flatMap((id, i) => [session(id, leadID), ...step(id, "worker", i * 3 + 1, 0)]),
  ]
}

async function sequence(mark: Mark, task: string, labels: string[], lesson = "tests") {
  for (const label of labels) {
    const [status = "", round] = label.split(":")
    const reviewer = ["finding", "changes_required", "pass", "inconclusive"].includes(status)
    const extra: { lesson?: string; round?: number } = status === "finding" ? { lesson } : {}
    if (round) extra.round = Number(round)
    assert.ok(
      await mark(
        reviewer ? "reviewer" : "lead",
        reviewer ? reviewerID : leadID,
        task,
        status === "finding" ? "changes_required" : status,
        extra,
      ),
      label,
    )
  }
}
const success = ["finding:1", "rework", "pass:2", "success"]

test("P1b S1a: pre-upgrade owners and marks survive alongside distinct builds and unavailable builds", async () => {
  const agent = {
    async list() {
      return { location, data: agents() }
    },
  }
  await fixture(assignments("ses_old"), { agent, record: mark => sequence(mark, "ses_old", ["rework", "success"]) })
  const old = new DatabaseSync(file)
  try {
    old.exec("DROP TABLE review_lessons; DROP TABLE task_builds")
  } finally {
    old.close()
  }
  await fixture([...step("ses_old", "worker", 4, 0), ...assignments("ses_other", "ses_unreadable")], {
    agent,
    record: mark => sequence(mark, "ses_other", success),
  })
  const db = new DatabaseSync(file)
  try {
    assert.equal(rows("SELECT * FROM task_builds").length, 2)
    db.prepare(
      "UPDATE task_builds SET build=CASE WHEN substr(session,1,10)=? THEN 'unavailable' ELSE 'b1-000000000000' END",
    ).run(shortID("ses_unreadable"))
  } finally {
    db.close()
  }
  const { text } = await fixture(assignments("ses_current"), { agent })
  const section = profileSection(text)
  assert.match(section, /legacy · 차단 0 · 미판정 0\n  첫 시도 성공 0\.0% .*최종 성공 100\.0% .*재작업 100\.0%/)
  assert.match(section, /unavailable · 차단 0 · 미판정 1/)
  assert.match(section, /b1-000000000000 · 차단 0 · 미판정 0/)
  assert.equal(section.match(/b1-\w+/g)!.length, 2)
  assert.equal(new Set(section.match(/p1-\w+/g)).size, 1)
  assert.match(text, /검증된 교훈 · tests 1/)
})

test("S1a: two subscribers cannot replay or replace lessons, and tree pruning cascades", async () => {
  const task = "ses_task"
  await fixture(assignments(task), {
    record: async first => {
      await sequence(first, task, ["finding", "pass:2"])
      await fixture([...step(task, "worker", 5, 0)], {
        record: async second => {
          await sequence(second, task, ["finding", "rework", "pass:2"], "migration")
          assert.deepEqual(
            rows("SELECT passed FROM review_lessons").map(row => row.passed),
            [null],
          )
          await sequence(first, task, ["pass:3", "success"])
          await sequence(second, task, ["pass:3", "success"])
        },
      })
    },
  })
  assert.equal(rows("SELECT * FROM task_builds").length, 1)
  assert.deepEqual(
    rows("SELECT * FROM review_lessons").map(r => [r.lesson, r.reworks, r.passed]),
    [["tests", 0, 3]],
  )
  await fixture(Array.from({ length: 128 }, (_, i) => session(`ses_root${i}`, undefined, 100 + i)))
  for (const table of ["review_lessons", "task_builds", "task_marks"])
    assert.deepEqual(rows(`SELECT * FROM ${table}`), [])
})

test("S1a: optional build and lesson write failures preserve owners, labels and the tool result", async () => {
  await fixture([])
  const db = new DatabaseSync(file)
  try {
    for (const name of ["task_builds", "review_lessons"])
      db.exec(`CREATE TRIGGER fail_${name} BEFORE INSERT ON ${name} BEGIN SELECT RAISE(ABORT,'private-error'); END`)
  } finally {
    db.close()
  }
  const { text } = await fixture(assignments("ses_failure"), { record: mark => sequence(mark, "ses_failure", success) })
  assert.match(text, /일부 기록/)
  assert.match(text, /최종 성공 100\.0%/)
  assert.doesNotMatch(text, /private-error|검증된 교훈/)
  assert.equal(rows("SELECT * FROM task_marks").length, 4)
  assert.deepEqual(rows("SELECT * FROM task_builds"), [])
  assert.deepEqual(rows("SELECT * FROM review_lessons"), [])
})

test("P1c: only finalized complete chains supply per-task step sums and cache-inclusive token means", async () => {
  const ids = ["ses_a", "ses_b", "ses_open", "ses_partial", "ses_missing", "ses_pending", "ses_incomplete"]
  const events = assignments(...ids)
  const missing = step("ses_missing", "worker", 41, 0)
  delete missing[1].data.tokens
  events.push(
    ...missing,
    step("ses_partial", "worker", 42, 0)[1],
    step("ses_pending", "worker", 43, 0)[0],
    step("ses_incomplete", "worker", 0, 0)[0],
    session("ses_hop", leadID),
    ...step("ses_hop", "worker-hard", 44, 0),
    ...step("ses_hop", "worker-hard", 45, 0),
  )
  const { text } = await fixture(events, {
    record: async mark => {
      assert.ok(await mark("lead", leadID, "ses_a", "escalated", { next_session_id: "ses_hop" }))
      for (const task of ids.filter(id => id !== "ses_open")) await sequence(mark, task, ["success"])
    },
  })
  assert.match(
    profileSection(text),
    /인과 아님.*\n.*미판정 1\n  첫 시도 성공 83\.3% .*최종 성공 100\.0% .*재작업 0\.0% .*\n  작업당 평균 · 단계 합 2ms · 토큰 40 \(2건\)/,
  )
})

test("L1a: verified lessons require ordered finding, correction, later PASS and success without later rejection", async () => {
  const invalid = [
    ["changes_required:1", ...success.slice(1)],
    success.slice(1),
    ["finding:1", "pass:2", "success"],
    ["finding:1", "rework", "success"],
    success.slice(0, -1),
    ["rework", "finding:1", "pass:2", "success"],
    ["finding:1", "pass:2", "rework", "success"],
    ["finding:2", "rework", "pass:1", "success"],
    ["finding:1", "rework", "success", "pass:2"],
    ["pass:2", "finding:1", "rework", "pass:2", "success"],
    [...success, "changes_required:3"],
    [...success, "inconclusive:3"],
    ...["blocked", "failed"].map(final => [...success.slice(0, -1), final]),
  ]
  const ids = invalid.map((_, i) => `ses_bad${i}`)
  const { text } = await fixture(assignments(...ids, "ses_good"), {
    record: async mark => {
      for (const [i, labels] of invalid.entries()) await sequence(mark, ids[i]!, labels)
      for (const [role, actor, status, lesson] of [
        ["lead", leadID, "success", "tests"],
        ["lead", leadID, "rework", "tests"],
        ["worker", leadID, "changes_required", "tests"],
        ["reviewer", reviewerID, "pass", "tests"],
        ["reviewer", reviewerID, "inconclusive", "tests"],
        ["reviewer", reviewerID, "changes_required", "constructor"],
        ["reviewer", reviewerID, "changes_required", "private-lesson"],
      ] as const)
        assert.equal(await mark(role, actor, "ses_good", status, { lesson }), false)
      await sequence(mark, "ses_good", success)
    },
  })
  assert.match(text, /검증된 교훈 · tests 1\n/)
  // A PASS is still recorded before an absent/failed final or a subsequent rejection.
  assert.deepEqual(
    rows<{ task: string }>("SELECT task FROM review_lessons WHERE passed IS NOT NULL")
      .map(r => r.task.slice(0, 10))
      .sort(),
    [ids[4]!, ...ids.slice(-4), "ses_good"].map(shortID).sort(),
  )
})

test("F2: lesson paths exclude workspace ancestors and outside targets, not matching directories inside", async () => {
  const { lessonHints }: typeof import("../src/lessons.js") = await import(join(root, "dist/lessons.js"))
  const workspace = join(temp, "tests/workspace")
  const hints = lessonHints({ workspace, directory: join(workspace, "repo"), lookup: () => true })
  const edit = (id: string, path: string) => hints("worker", id, [path], false)
  assert.deepEqual(edit("a", join(workspace, "repo/src/a.ts")), [])
  assert.deepEqual(edit("a", join(temp, "tests/workspace-other/tests/a.ts")), [])
  assert.deepEqual(edit("a", "../../tests/a.ts"), [])
  assert.deepEqual(edit("a", "tests/../src/a.ts"), [])
  const expected = [
    "LESSON (tests): Add a regression case that fails before the fix and exercises the changed behavior.",
  ]
  assert.deepEqual(edit("a", join(workspace, "repo/tests/a.ts")), expected)
  assert.deepEqual(edit("b", "tests/a.ts"), expected)
})

test("F1 L1b S1b: only matching later direct calls reuse fixed hints; no raw evidence or free text in storage", async () => {
  const lessons = ["tests", "migration", "contract", "dependency"]
  const ids = lessons.map(x => `ses_private_${x}`)
  const scope = { ...location, directory: temp }
  const events = [...assignments(...ids), session("ses_hop", leadID), ...step("ses_hop", "worker-hard", 50, 0)]
  await fixture(
    events.map(e => ({ ...e, location: scope })),
    {
      scope,
      agent: {
        async list() {
          return { location: scope, data: agents() }
        },
      },
      record: async mark => {
        assert.ok(await mark("lead", leadID, ids[0]!, "escalated", { next_session_id: "ses_hop" }))
        assert.equal(
          await mark("reviewer", reviewerID, ids[0]!, "changes_required", { lesson: "private-lesson-text" }),
          false,
        )
        for (const [i, id] of ids.entries()) await sequence(mark, id, success, lessons[i])
      },
    },
  )
  const check =
    (hooks: Hooks) =>
    async (sessionID: string, tool: string, input: object | string, overrides = {}) => {
      const call = {
        sessionID,
        tool,
        input,
        id: "private-call",
        messageID: "private-message",
        agent: "worker",
        status: "completed",
        result: { content: "private-output", metadata: { status: "completed", exit: 0 } },
        ...overrides,
      }
      await hooks.get("execute.after")!(call)
      return call.result.content
        .split("\n")
        .filter(line => line.startsWith("LESSON"))
        .join("\n")
    }
  const path = { path: "private-path/tests/a.ts" }
  await fixture([], {
    scope,
    check: async (_, tools, hooks) => {
      assert.match(tools.get("harness_outcome")!.description, /Optional lesson/)
      const call = check(hooks)
      for (const id of [ids[0]!, "ses_hop"]) assert.equal(await call(id, "edit", path), "")
      for (const agent of ["lead", "reviewer", "scout", "qa", "orchestrator", "unknown"])
        assert.equal(await call("ses_later", "edit", path, { agent }), "")
      for (const overrides of [{ codemode: true }, { status: "error", error: { message: "private-error" } }])
        assert.equal(await call("ses_later", "edit", path, overrides), "")
      assert.equal(await call("ses_later", "read", path), "")
      assert.equal(await call("ses_later", "edit", { path: "src/contest.ts" }), "")
      assert.equal(
        await call("ses_later", "edit", path),
        "LESSON (tests): Add a regression case that fails before the fix and exercises the changed behavior.",
      )
      assert.equal(await call("ses_later", "write", path), "")
      assert.equal(
        await call("ses_later", "write", { filePath: "migrations/1.sql" }, { agent: "worker-lite" }),
        "LESSON (migration): Review upgrade, rollback and data integrity. Execute them only on disposable test data within the task's scope, never on live data.",
      )
      assert.equal(
        await call("ses_later", "patch", "*** Update File: a.proto\n*** Add File: package.json", {
          agent: "worker-hard",
        }),
        "LESSON (contract): Check both producers and consumers for compatibility with the changed contract.\n" +
          "LESSON (dependency): Check manifest and lockfile consistency. Only if the task authorizes installs, validate a clean install in a disposable copy; otherwise report it as unverified.",
      )
      const shell = (command: string, exit = 0) =>
        call(
          "ses_solo",
          "shell",
          { command, workdir: "private-path" },
          { agent: "solo", result: { content: "private-output", metadata: { status: "completed", exit } } },
        )
      assert.equal(await shell("npm test && npm run build"), "")
      assert.equal(await shell("npm test private-command", 1), "")
      assert.match(await shell("npm test private-command"), /LESSON \(tests\)/)
      assert.equal(await shell("pytest"), "")
    },
  })
  await fixture([], {
    scope: { ...scope, workspaceID: "other" },
    check: async (_, __, hooks) => {
      assert.equal(await check(hooks)("ses_other", "edit", path), "")
    },
  })
  assert.doesNotMatch(readFileSync(file, "latin1"), /private|LESSON|regression case/)
  const db = new DatabaseSync(file)
  try {
    db.exec("UPDATE review_lessons SET lesson='injected text'")
  } finally {
    db.close()
  }
  await fixture([], {
    scope,
    check: async (summary, _, hooks) => {
      assert.doesNotMatch(await summary({}), /injected|검증된 교훈/)
      assert.equal(await check(hooks)("ses_new", "edit", path), "")
    },
  })
})

const pending = () => rows<Record<string, string> & { target: string }>("SELECT * FROM pending_escalations")

test("one escalation before the replacement starts gives the same report as one after it starts", async () => {
  const lead = "ses_lead",
    task = "ses_first",
    next = "ses_next"
  const events = [session(lead), session(task, lead), ...step(task, "worker-lite", 1, 0), session(next, lead)]
  const replacement = step(next, "worker", 3, 0.25)
  const agent = {
    async list() {
      return { location, data: agents() }
    },
  }
  const link = (mark: Mark) => mark("lead", lead, task, "escalated", { next_session_id: next })
  const finish = async (mark: Mark) => assert.ok(await mark("lead", lead, task, "success"))
  const scope = { ...location, workspaceID: "normal" }
  const normal = await fixture(
    [...events, ...replacement].map(e => ({ ...e, location: scope })),
    {
      scope,
      agent,
      record: async mark => {
        assert.ok(await link(mark))
        await finish(mark)
      },
    },
  )
  let accepted: boolean | undefined
  const early = await fixture(
    [
      ...events,
      async mark => {
        accepted = await link(mark)
      },
      ...replacement,
    ],
    { agent, record: finish },
  )
  assert.ok(accepted)
  assert.equal(early.text, normal.text)
  assert.match(early.text, /lite → worker 1건/)
  assert.match(early.text, /최초 담당 기준 1건/)
  assert.match(profileSection(early.text), /p1-[a-f0-9]{12} .*?\n  첫 시도 성공 0\.0% \(0\/1\)/)
  assert.deepEqual(pending(), [])
})

test("pending handoffs survive a reload and a later lead final; duplicate calls and events count once", async () => {
  const lead = "ses_private_lead",
    task = "ses_private_task",
    next = "ses_private_next"
  const link = (mark: Mark) => mark("lead", lead, task, "escalated", { next_session_id: next })
  const start = step(next, "worker-hard", 3, 1)[0]
  const before = await fixture(
    [session(lead), session(task, lead), ...step(task, "worker", 1, 0), session(next, lead)],
    {
      record: async mark => {
        assert.ok(await link(mark))
        assert.ok(await link(mark))
        assert.ok(await mark("lead", lead, task, "success"))
      },
    },
  )
  assert.match(before.text, /worker → hard 0건/)
  const held = pending()
  assert.equal(held.length, 1)
  for (const id of Object.values(held[0]!)) assert.match(id, /^[a-f0-9]{64}$/)
  assert.doesNotMatch(readFileSync(file, "latin1") + before.text, /private/)
  const { text } = await fixture([start])
  assert.deepEqual(pending(), [])
  assert.match(text, /worker → hard 1건/)
  assert.match(text, /최초 담당 기준 1건/)
  assert.match(profileSection(text), /첫 시도 성공 0\.0% \(0\/1\) · 최종 성공 100\.0% \(1\/1\)/)
  assert.equal((await fixture([start], { record: async mark => assert.ok(await link(mark)) })).text, text)
})

test("only the assigning parent can reserve an unclaimed sibling for each hop of a chain", async () => {
  const lead = "ses_lead",
    parent = "ses_parent",
    task = "ses_task",
    next = "ses_next",
    last = "ses_last"
  await fixture(
    [
      session(lead),
      session(parent, lead),
      session(task, parent),
      ...step(task, "worker-lite", 1, 0),
      session("ses_other", parent),
      ...step("ses_other", "worker-lite", 2, 0),
      session(next, parent),
      session(last, parent),
      session("ses_foreign", lead),
      session("ses_ready", parent),
      ...step("ses_ready", "worker", 4, 0),
    ],
    {
      record: async mark => {
        const link = (next_session_id: string) => mark("orchestrator", parent, task, "escalated", { next_session_id })
        assert.equal(await mark("lead", lead, task, "escalated", { next_session_id: next }), false)
        for (const id of [task, "ses_foreign", "ses_unknown"]) assert.equal(await link(id), false)
        assert.ok(await link(next))
        assert.equal(await mark("orchestrator", parent, "ses_other", "escalated", { next_session_id: next }), false)
        assert.ok(await link(last))
        assert.equal(await mark("orchestrator", parent, "ses_other", "escalated", { next_session_id: last }), false)
        assert.ok(await link("ses_ready"))
      },
    },
  )
  await fixture(step(next, "worker", 6, 0.2), {
    record: async mark => {
      assert.ok(await mark("lead", lead, next, "success")) // The abandoned sibling started late, independently.
      assert.equal(await mark("lead", lead, "ses_ready", "success"), false)
      assert.ok(await mark("orchestrator", parent, task, "escalated", { next_session_id: last }))
    },
  })
  const { text } = await fixture(step(last, "worker-hard", 8, 0.4))
  assert.deepEqual(pending(), [])
  assert.match(text, /최초 담당 기준 3건/)
  assert.match(text, /lite → worker 1건 · worker → hard 1건/)
})

for (const ready of [false, true])
  for (const reload of [false, true]) {
    test(`replace a never-started handoff with a ${ready ? "running" : "waiting"} sibling, reload=${reload}`, async () => {
      const lead = "ses_lead",
        task = "ses_task",
        abandoned = "ses_abandoned",
        next = "ses_next"
      const accepted: boolean[] = []
      const link = async (mark: Mark, next_session_id: string) => {
        accepted.push(await mark("lead", lead, task, "escalated", { next_session_id }))
      }
      const events: Item[] = [
        session(lead),
        session(task, lead),
        ...step(task, "worker-lite", 1, 0),
        session(abandoned, lead),
      ]
      if (reload) {
        await fixture(events, { record: mark => link(mark, abandoned) })
        events.length = 0
      } else events.push(mark => link(mark, abandoned))
      const replacement = step(next, "worker", 5, 0.25)
      events.push(session(next, lead))
      if (ready) events.push(...replacement)
      let held: string[] | undefined
      events.push(async mark => {
        await link(mark, next)
        await link(mark, next)
        held = pending().map(row => row.target.slice(0, 10))
      })
      if (!ready) events.push(...replacement)
      const { text } = await fixture(events, {
        record: async mark => assert.ok(await mark("lead", lead, task, "success")),
      })
      assert.deepEqual(accepted, [true, true, true])
      assert.deepEqual(held, ready ? [] : [shortID(next)])
      assert.deepEqual(pending(), [])
      assert.match(text, /최초 담당 기준 1건/)
      assert.match(text, /lite → worker 1건/)
      assert.match(profileSection(text), /첫 시도 성공 0\.0% \(0\/1\) · 최종 성공 100\.0% \(1\/1\)/)
    })
  }

test("invalid or post-final replacements leave both tasks' reservations intact", async () => {
  const lead = "ses_lead",
    task = "ses_task",
    next = "ses_next",
    other = "ses_other",
    claimed = "ses_claimed"
  await fixture(
    [
      session(lead),
      session(task, lead),
      ...step(task, "worker", 5, 0),
      session(next, lead),
      session(other, lead),
      ...step(other, "worker", 6, 0),
      session(claimed, lead),
      session("ses_wrong", lead),
      ...step("ses_wrong", "worker", 8, 0),
      session("ses_old", lead),
      ...step("ses_old", "worker-hard", 1, 0),
      session("ses_waiting", lead),
      session("ses_ready", lead),
      ...step("ses_ready", "worker-hard", 10, 0),
    ],
    {
      record: async mark => {
        const link = (next_session_id: string) => mark("lead", lead, task, "escalated", { next_session_id })
        assert.ok(await link(next))
        assert.ok(await mark("lead", lead, other, "escalated", { next_session_id: claimed }))
        const held = pending()
        for (const id of [claimed, "ses_wrong", "ses_old"]) assert.equal(await link(id), false)
        assert.deepEqual(pending(), held)
        assert.ok(await mark("lead", lead, task, "success"))
        for (const id of ["ses_waiting", "ses_ready"]) assert.equal(await link(id), false)
        assert.ok(await link(next))
        assert.deepEqual(pending(), held)
      },
    },
  )
  const { text } = await fixture([...step(next, "worker-hard", 12, 0), ...step(claimed, "worker-hard", 14, 0)])
  assert.deepEqual(pending(), [])
  assert.match(text, /worker → hard 2건/)
  assert.match(profileSection(text), /첫 시도 성공 0\.0% \(0\/1\)/)
})

test("a QA start cancels a reservation without touching usage; a later worker switch cannot revive it", async () => {
  const lead = "ses_lead",
    task = "ses_task",
    qa = "ses_qa",
    next = "ses_next"
  const link = (mark: Mark, next_session_id: string) => mark("lead", lead, task, "escalated", { next_session_id })
  const before = await fixture(
    [session(lead), session(task, lead), ...step(task, "worker-lite", 1, 0), session(qa, lead), session(next, lead)],
    { record: async mark => assert.ok(await link(mark, qa)) },
  )
  assert.equal(pending().length, 1)
  const sessions = rows("SELECT * FROM usage_sessions")
  const after = await fixture([step(qa, "qa", 100, 0)[0], step("ses_unobserved", "scout", 101, 0)[0]])
  assert.equal(after.text, before.text)
  assert.deepEqual(rows("SELECT * FROM usage_sessions"), sessions)
  assert.deepEqual(pending(), [])
  const markers = rows<Record<string, string>>("SELECT * FROM non_worker_starts")
  assert.equal(markers.length, 1)
  for (const id of Object.values(markers[0]!)) assert.match(id, /^[a-f0-9]{64}$/)
  await fixture([], { record: async mark => assert.equal(await link(mark, qa), false) })
  const switched = await fixture([switchAgent(qa, "qa", "worker", 102), ...step(qa, "worker", 103, 0)], {
    record: async mark => {
      assert.equal(await link(mark, qa), false)
      assert.ok(await link(mark, next))
    },
  })
  assert.match(switched.text, /최초 담당 기준 2건/)
  assert.match(switched.text, /lite → worker 0건/)
  const { text } = await fixture(step(next, "worker", 105, 0))
  assert.match(text, /최초 담당 기준 2건/)
  assert.match(text, /lite → worker 1건/)
  assert.deepEqual(pending(), [])
})

test("known pre-upgrade QA usage blocks a reservation; unknown steps neither block nor cancel it", async () => {
  const lead = "ses_lead",
    task = "ses_task",
    qa = "ses_qa",
    next = "ses_next"
  const [start, end] = step(next, "worker-hard", 10, 0)
  await fixture([
    session(lead),
    session(task, lead),
    ...step(task, "worker", 1, 0),
    session(qa, lead),
    ...step(qa, "qa", 3, 0),
    session(next, lead),
    end,
  ])
  const old = new DatabaseSync(file)
  try {
    old.exec("DROP TABLE IF EXISTS non_worker_starts")
  } finally {
    old.close()
  }
  await fixture([], {
    record: async mark => {
      assert.equal(await mark("lead", lead, task, "escalated", { next_session_id: qa }), false)
      assert.ok(await mark("lead", lead, task, "escalated", { next_session_id: next }))
    },
  })
  await fixture([end])
  assert.equal(pending().length, 1)
  assert.match((await fixture([start])).text, /worker → hard 1건/)
  assert.deepEqual(pending(), [])
})

test("an earlier final blocks reservations; resolution rechecks lineage, chronology and the current tier", async () => {
  const lead = "ses_lead",
    cases = ["final", "older", "same", "foreign", "switched"]
  const events = [session(lead)]
  for (const id of cases)
    events.push(session(`ses_${id}`, lead), ...step(`ses_${id}`, "worker-lite", 10, 0), session(`ses_new_${id}`, lead))
  events.push(switchAgent("ses_switched", "worker-lite", "worker", 12), ...step("ses_switched", "worker", 13, 0))
  await fixture(events, {
    record: async mark => {
      assert.ok(await mark("lead", lead, "ses_final", "success"))
      for (const id of cases)
        assert.equal(
          await mark("lead", lead, `ses_${id}`, "escalated", { next_session_id: `ses_new_${id}` }),
          id !== "final",
        )
    },
  })
  assert.equal(pending().length, 4)
  const { text } = await fixture([
    ...step("ses_new_final", "worker", 20, 0),
    ...step("ses_new_older", "worker", 9, 0),
    ...step("ses_new_same", "worker-lite", 20, 0),
    ...step("ses_new_same", "worker", 22, 0),
    session("ses_new_foreign", "ses_elsewhere"),
    ...step("ses_new_foreign", "worker", 20, 0),
    ...step("ses_new_switched", "worker-hard", 20, 0),
  ])
  assert.deepEqual(pending(), [])
  assert.match(text, /최초 담당 기준 9건/)
  assert.match(text, /lite → worker 1건 · worker → hard 1건/)
  assert.match(text, /lite → hard 0건/)
  assert.match(profileSection(text), /첫 시도 성공 100\.0% \(1\/1\)/)
})

test("a failed promotion write rolls back both the owner and consumption of the pending call", async () => {
  const lead = "ses_lead",
    task = "ses_task",
    next = "ses_next"
  await fixture([session(lead), session(task, lead), ...step(task, "worker-lite", 1, 0), session(next, lead)], {
    record: async mark => assert.ok(await mark("lead", lead, task, "escalated", { next_session_id: next })),
  })
  const start = step(next, "worker-hard", 5, 0)[0]
  const db = new DatabaseSync(file)
  try {
    db.exec(`CREATE TRIGGER reject_handoff BEFORE INSERT ON usage_events WHEN NEW.promotion <> ''
      BEGIN SELECT RAISE(ABORT, 'test failure'); END`)
    assert.match((await fixture([start])).text, /일부 기록/)
    assert.equal(pending().length, 1)
    assert.equal(rows("SELECT * FROM task_owners").length, 1)
    db.exec("DROP TRIGGER reject_handoff")
  } finally {
    db.close()
  }
  assert.match((await fixture([start])).text, /lite → hard 1건/)
  assert.deepEqual(pending(), [])
})

test("pending table upgrades in place; event-time pruning expires both resolved and waiting links", async () => {
  const lead = "ses_lead"
  const agent = {
    async list() {
      return { location, data: agents() }
    },
  }
  const original = await fixture([session(lead), session("ses_old", lead), ...step("ses_old", "worker", 1, 0.25)], {
    agent,
    record: async mark => assert.ok(await mark("lead", lead, "ses_old", "success")),
  })
  const old = new DatabaseSync(file)
  try {
    old.exec("DROP TABLE IF EXISTS pending_escalations")
  } finally {
    old.close()
  }
  assert.equal((await fixture([])).text, persisted(original.text))
  assert.deepEqual(pending(), [])
  const tasks = ["ses_a", "ses_b"]
  await fixture(
    tasks.flatMap(id => [session(id, lead), ...step(id, "worker", 5, 0), session(id + "_new", lead)]),
    {
      record: async mark => {
        for (const id of tasks) assert.ok(await mark("lead", lead, id, "escalated", { next_session_id: id + "_new" }))
      },
    },
  )
  await fixture(step("ses_a_new", "worker-hard", 10, 0))
  await fixture([session("ses_review", lead), step("ses_review", "reviewer", 1000, 0)[0]])
  assert.equal(pending().length, 1)
  assert.equal(rows("SELECT * FROM non_worker_starts").length, 1)
  const { text } = await fixture(Array.from({ length: 128 }, (_, i) => session(`root-${i}`, undefined, 100 + i)))
  assert.doesNotMatch(text, /작업 품질|에스컬레이션/)
  assert.deepEqual(pending(), [])
  assert.deepEqual(rows("SELECT * FROM non_worker_starts"), [])
  assert.deepEqual(rows("PRAGMA foreign_key_check"), [])
})

test("profiles follow the first observed step across live changes, late events, resumes and both handoffs", async () => {
  const lead = "ses_lead",
    first = "ses_first",
    next = "ses_next",
    fresh = "ses_fresh"
  const data: (AgentList["data"][number] & { instructions?: Record<string, string> })[] = agents()
  data[1]!.instructions = { selected: "private-selected", unselected: "private-unselected" }
  let reads = 0
  const agent = {
    async list() {
      reads++
      return { location, data }
    },
  }
  const { text } = await fixture(
    [
      session(lead),
      session(first, lead),
      session(next, lead),
      session(fresh, lead),
      ...step(first, "worker-lite", 10, 0),
      () => {
        data[0]!.system += "\nprivate-change"
      },
      ...step(first, "worker-lite", 2, 0),
      ...step(first, "worker-lite", 11, 0),
      switchAgent(first, "worker-lite", "worker", 13),
      ...step(first, "worker", 14, 0),
      ...step(next, "worker-hard", 16, 1),
      ...step(fresh, "worker", 18, 0),
    ],
    {
      agent,
      record: async mark => {
        assert.ok(await mark("lead", lead, first, "escalated", { next_session_id: next }))
        assert.ok(await mark("lead", lead, first, "success"))
        assert.ok(await mark("lead", lead, fresh, "success"))
      },
    },
  )
  const section = profileSection(text)
  assert.match(section, /기록.*누락.*과대평가/)
  assert.match(
    section,
    /p1-[a-f0-9]{12} · b1-[a-f0-9]{12} · 차단 0 · 미판정 0\n  첫 시도 성공 0\.0% \(0\/1\) · 최종 성공 100\.0% \(1\/1\)/,
  )
  assert.match(
    section,
    /p1-[a-f0-9]{12} · b1-[a-f0-9]{12} · 차단 0 · 미판정 0\n  첫 시도 성공 100\.0% \(1\/1\) · 최종 성공 100\.0% \(1\/1\)/,
  )
  assert.equal(new Set(section.match(/p1-\w+/g)).size, 2)
  assert.equal(reads, 3)
  data[2]!.steps++
  // Resume adds a step to the same group without changing identity or rates.
  assert.match(section, /단계 합 5ms · 토큰 100/)
  assert.equal(
    profileSection((await fixture(step(first, "worker", 21, 0), { agent })).text),
    section.replace("단계 합 5ms · 토큰 100", "단계 합 6ms · 토큰 120"),
  )
  assert.equal(reads, 3)
  assert.doesNotMatch(readFileSync(file, "latin1") + text, /private/)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const profiles = db.prepare("SELECT session, profile FROM task_profiles").all() as {
      session: string
      profile: string
    }[]
    assert.equal(profiles.length, 3)
    const id = (s: string) => profiles.find(p => p.session.startsWith(shortID(s)))!.profile
    assert.notEqual(id(first), id(fresh))
    assert.equal(id(next), id(fresh))
    assert.match(section, new RegExp(`${id(first)} · b1-[a-f0-9]{12} · 차단 0 · 미판정 0\n  첫 시도 성공 0.0%`))
  } finally {
    db.close()
  }
})

test("a provider, model or variant reload before lookup leaves the original task unknown even after resume", async () => {
  const changes = [{ providerID: "private-provider" }, { id: "private-model" }, { variant: "private-variant" }]
  let reads = 0
  const events = changes.flatMap((_, i) => step(`ses_mismatch_${i}`, "worker-lite", i * 2, 0))
  const { text } = await fixture(
    [...events, ...step("ses_match", "worker-lite", 7, 0), ...step("ses_mismatch_0", "worker-lite", 9, 0)],
    {
      agent: {
        async list() {
          const data = agents()
          Object.assign(data.find(item => item.id === "worker-lite")!.model, changes[reads++])
          return { location, data }
        },
      },
    },
  )
  assert.equal(reads, 4)
  assert.match(profileSection(text), /unknown · b1-[a-f0-9]{12} · 차단 0 · 미판정 3/)
  assert.match(text, /모델 불일치 3/)
  assert.match(profileSection(text), /p1-[a-f0-9]{12} · b1-[a-f0-9]{12} · 차단 0 · 미판정 1/)
  assert.doesNotMatch(readFileSync(file, "latin1") + text, /private/)
})

test("each recorded correction excludes first pass only; blocked and unlabeled are outside both denominators", async () => {
  const lead = "ses_lead",
    qa = "ses_qa",
    reviewer = "ses_reviewer"
  const events = [session(lead), session(qa, lead), session(reviewer, lead)]
  const cases = ["clean", "rework", "qa", "review", "inplace", "skip", "new", "next", "failed", "blocked", "open"]
  for (const [i, name] of cases.entries()) {
    const task = `ses_case_${name}`
    const role = name === "next" ? "worker-hard" : name === "skip" ? "worker-lite" : "worker"
    events.push(session(task, lead), ...step(task, role, i * 3, 0))
    if (name === "inplace" || name === "skip") events.push(switchAgent(task, role, "worker-hard", i * 3 + 2))
  }
  const { text } = await fixture(events, {
    agent: {
      async list() {
        return { location, data: agents() }
      },
    },
    record: async mark => {
      assert.ok(await mark("lead", lead, "ses_case_new", "escalated", { next_session_id: "ses_case_next" }))
      for (const name of cases) {
        if (name === "next" || name === "open") continue
        const final = ["blocked", "failed"].includes(name) ? name : "success"
        assert.ok(await mark("lead", lead, `ses_case_${name}`, final))
      }
      assert.ok(await mark("reviewer", reviewer, "ses_case_clean", "inconclusive"))
      assert.ok(await mark("qa", qa, "ses_case_clean", "unverified"))
      assert.ok(await mark("lead", lead, "ses_case_rework", "rework"))
      assert.ok(await mark("lead", lead, "ses_case_rework", "rework", { round: 2 }))
      assert.ok(await mark("qa", qa, "ses_case_qa", "failed"))
      assert.ok(await mark("qa", qa, "ses_case_qa", "verified", { round: 2 }))
      assert.ok(await mark("reviewer", reviewer, "ses_case_review", "changes_required"))
      assert.ok(await mark("reviewer", reviewer, "ses_case_review", "pass", { round: 2 }))
    },
  })
  assert.match(text, /최초 담당 기준 10건/)
  assert.match(
    profileSection(text),
    /p1-[a-f0-9]{12} · b1-[a-f0-9]{12} · 차단 1 · 미판정 1\n  첫 시도 성공 12\.5% \(1\/8\) · 최종 성공 87\.5% \(7\/8\) · 재작업 11\.1% \(1\/9\)/,
  )
})

test("pre-profile owners stay unknown after upgrade; known profiles are scoped and cascade with their tree", async () => {
  const task = "ses_old",
    lead = "ses_lead"
  const agent = {
    async list() {
      return { location, data: agents() }
    },
  }
  const events = [session(lead), session(task, lead), ...step(task, "worker", 1, 0.25)]
  const { text } = await fixture(events, { record: async mark => assert.ok(await mark("lead", lead, task, "success")) })
  const old = new DatabaseSync(file)
  try {
    old.exec("DROP TABLE task_profiles")
  } finally {
    old.close()
  }
  assert.match(text, /조회 불가 1/)
  const upgraded = (await fixture([], { agent })).text
  assert.match(upgraded, /원인 미기록 1/)
  assert.equal(profileSection(upgraded), profileSection(text))
  const resumed = await fixture([...step(task, "worker", 3, 0.5), ...step(task, "worker", 0, 0)], { agent })
  assert.match(
    profileSection(resumed.text),
    /unknown · b1-[a-f0-9]{12} · 차단 0 · 미판정 0\n  첫 시도 성공 100\.0% \(1\/1\) · 최종 성공 100\.0% \(1\/1\) · 재작업 0\.0%/,
  )
  assert.match(resumed.text, /합계 \$0\.75/)
  const scope = { ...location, workspaceID: "other" }
  const other = await fixture(
    events.map(e => ({ ...e, location: scope })),
    { scope, agent },
  )
  assert.match(
    profileSection(other.text),
    /p1-[a-f0-9]{12} · b1-[a-f0-9]{12} · 차단 0 · 미판정 1\n  첫 시도 성공 — \(0\/0\) · 최종 성공 — \(0\/0\)/,
  )
  await fixture([session("ses_new", lead), ...step("ses_new", "worker", 10, 0)], { agent })
  const roots = Array.from({ length: 128 }, (_, i) => session(`root-${i}`, undefined, 100 + i))
  await fixture(roots.slice(0, 127))
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const count = db.prepare("SELECT count(*) n FROM task_profiles")
    assert.equal(count.get()!.n, 2)
    assert.equal(profileSection((await fixture(roots.slice(-1))).text), undefined)
    assert.equal(count.get()!.n, 1)
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [])
    assert.equal((await fixture([], { scope })).text, other.text)
  } finally {
    db.close()
  }
})

test("failed profile reads never use stale data or leak diagnostics, and later events still collect", async () => {
  let reads = 0
  const agent = {
    async list() {
      if (++reads === 2) throw new Error("private-error")
      return { location, data: agents() }
    },
  }
  const { text } = await fixture(
    [
      ...step("ses_ok", "worker", 1, 0.1),
      ...step("ses_missing", "worker", 3, 0.2),
      ...step("ses_missing", "worker", 5, 0.3),
      ...step("ses_other", "worker", 7, 0.4),
    ],
    { agent },
  )
  assert.equal(reads, 3)
  assert.match(profileSection(text), /unknown · b1-[a-f0-9]{12} · 차단 0 · 미판정 1/)
  assert.match(profileSection(text), /p1-[a-f0-9]{12} · b1-[a-f0-9]{12} · 차단 0 · 미판정 2/)
  assert.match(text, /조회 불가 1/)
  assert.match(text, /합계 \$1 · 토큰 80/)
  assert.doesNotMatch(readFileSync(file, "latin1") + text, /private|수집이 중단/)
  assert.equal((await fixture([], { agent })).text, text)
})

test("overlapping subscribers cannot fill or replace a claimed profile during lookup", async () => {
  const start = step("ses_overlap", "worker", 5, 0)[0]
  const claimed = Promise.withResolvers<void>(),
    release = Promise.withResolvers<AgentList>()
  const initial = fixture([start], {
    agent: {
      list() {
        claimed.resolve()
        return release.promise
      },
    },
  })
  await claimed.promise
  let reads = 0
  const competing = {
    async list() {
      reads++
      return { location, data: agents() }
    },
  }
  const second = await fixture([start, step("ses_overlap", "worker", 1, 0)[0]], { agent: competing })
  release.resolve({ location, data: agents() })
  const first = await initial
  assert.equal(reads, 0)
  assert.match(profileSection(second.text), /unknown/)
  assert.match(profileSection(first.text), /p1-[a-f0-9]{12} · b1-[a-f0-9]{12} · 차단 0 · 미판정 1/)
  assert.equal((await fixture([start], { agent: competing })).text, first.text)
  assert.equal(reads, 0)
})

test("each TUI profile page keeps the caveat, ID and rates together", async () => {
  const data = agents()
  const events = Array.from({ length: 7 }, (_, i) => step(`ses_${i}`, "worker", i, 0)[0])
  const { text } = await fixture(events, {
    agent: {
      async list() {
        data[0]!.steps++
        return { location, data }
      },
    },
  })
  let command!: Shortcut, pages!: Page[]
  tui.setup({
    client: {
      rpc: () => ({
        async summary() {
          return text
        },
      }),
    },
    location,
    keymap: {
      layer(factory) {
        command = factory().commands[0]
      },
    },
    ui: {
      dialog: {
        async select({ options }) {
          pages = options.filter(item => item.title.startsWith("품질 · 프로필별")).map(item => item.value)
        },
      },
    },
  })
  await command.run()
  assert.deepEqual(
    pages.map(page => page.message.split("\n").length),
    [12, 9],
  )
  for (const page of pages) {
    assert.match(page.title, /인과 아님.*누락.*과대평가/)
    assert.match(page.message, /^p1-[a-f0-9]{12} · b1-[a-f0-9]{12} .*미판정 1\n  첫 시도 성공/)
    assert.match(page.message, /최종 성공 — \(0\/0\) · 재작업 — \(0\/0\)\n  작업당 평균 .* \(0건\)$/)
  }
})

test("a locked outcome write is nonfatal, remains unknown and expires with its tree", async () => {
  const child = "ses_child",
    lead = "ses_lead"
  await fixture([session(lead), session(child, lead), ...step(child, "worker", 1, 0.2)])
  const lock = new DatabaseSync(file)
  try {
    lock.exec("BEGIN IMMEDIATE")
    const result = await fixture([], {
      record: async mark => {
        assert.equal(await mark("lead", lead, child, "success"), false)
      },
    })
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
    assert.equal(db.prepare("SELECT count(*) n FROM task_marks").get()!.n, 0)
  } finally {
    db.close()
  }
})

test("missing creation, start or usage is visible; late ancestry and duplicate measurements enrich exactly once", async () => {
  const [start, end] = step("orphan", "qa", 10, 0.00001234, "high")
  const { text } = await fixture([
    end,
    event("step.failed", 15, { sessionID: "orphan", assistantMessageID: "unknown" }),
  ])
  assert.match(text, /루트 생성 미관측 1개/)
  assert.match(text, /토큰 미보고 1건 \/ 비용 미보고 1건/)
  assert.match(text, /\? · \$0\.00001234\* · 토큰 20\*/)
  const late = await fixture([
    session("orphan", "middle"),
    session("middle", "root"),
    session("root"),
    ...step("root", "lead", 2, 1),
    start,
    end,
    end,
  ])
  assert.doesNotMatch(late.text, /루트 생성 미관측/)
  assert.match(late.text, /트리 1개 \/ 세션 2개 \/ 단계 3건/)
  assert.match(late.text, /합계 \$1\.00001234\* · 토큰 40\*/)
  assert.match(late.text, /openai\/gpt-5#high · \$0\.00001234 · 토큰 20/)
})

test("latency eviction cannot split usage, and pruning expires an entire inactive tree per scope", async () => {
  const events = [
    session("old"),
    session("old-child", "old"),
    ...step("old-child", "worker", 1, 7),
    session("long"),
    session("child", "long"),
  ]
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
    assert.equal(db.prepare("SELECT count(*) n FROM usage_events").get()!.n, 267)
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [])
  } finally {
    db.close()
  }
})

test("TUI can select the final page of a long session list with a single summary request", async () => {
  const events = [session("root")]
  for (let i = 0; i < 13; i++) events.push(session(`child-${i}`, "root"), ...step(`child-${i}`, "worker", i * 2, i + 1))
  const { text } = await fixture(events)
  let command!: Shortcut,
    page!: Page,
    requests = 0
  tui.setup({
    client: {
      rpc: () => ({
        async summary() {
          requests++
          return text
        },
      }),
    },
    location: { directory: location.directory },
    keymap: {
      layer(factory) {
        command = factory().commands[0]
      },
    },
    ui: {
      dialog: {
        async select({ options }) {
          return options.find(item => /^세션별.*\(2\/2\)$/.test(item.title))!.value
        },
        async alert(options) {
          page = options
        },
      },
    },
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
  db.exec(`DROP TABLE IF EXISTS non_worker_starts; DROP TABLE IF EXISTS pending_escalations;
    DROP TABLE task_profiles; DROP TABLE task_marks;
    DROP TABLE task_owners; DROP TABLE usage_events; DROP TABLE usage_sessions`)
  db.close()
  assert.match((await fixture([])).text, /실행 종료 1건 · 실패 1/)
  const { text } = await fixture([session("new"), ...step("new", "worker", 2, 0.1)])
  assert.match(text, /실행 종료 1건 · 실패 1/)
  assert.match(text, /합계 \$0\.1 · 토큰 20/)
})

test("missing and foreign events are ignored; reopening preserves only matching scope", async () => {
  const close = vi.spyOn(DatabaseSync.prototype, "close")
  const other = { ...location, workspaceID: "other" }
  const { text } = await fixture(
    [
      { ...event("execution.failed", 1), location: undefined },
      { ...event("execution.failed", 2), location: { directory: `${location.directory}/nested` } },
      { ...event("execution.failed", 3), location: other },
      event("execution.succeeded", 4),
    ],
    { check: async summary => assert.match(await summary({ workspaceID: "other" }), /현재 워크스페이스/) },
  )
  assert.equal(close.mock.calls.length, 1)
  assert.match(text, /최근 기록 1건/)
  assert.equal((await fixture([])).text, text)
  for (const scope of [
    other,
    { ...location, directory: "/other" },
    { ...location, project: { ...location.project, id: "other" } },
  ])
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
  await Promise.all(
    ["0", "1"].map(i => promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker, i], { cwd: root })),
  )
  const stored = rows<{ scope: string; created: number }>()
  assert.equal(stored.length, 129)
  assert.equal(Math.min(...stored.filter(row => row.scope === "other").map(row => row.created)), 32)
  assert.match((await fixture([])).text, /실행 종료 1건 · 실패 1/)
})

test("eviction omits missing durations and a replay cannot erase a measured sample", async () => {
  const starts = Array.from({ length: 257 }, (_, i) =>
    event("step.started", i, { started: i, agent: "build", model, assistantMessageID: `msg${i}` }),
  )
  const end = event("step.ended", 300, { assistantMessageID: "msg256", finish: "stop" })
  const { text } = await fixture([...starts, event("step.failed", 290, { assistantMessageID: "msg0" }), end])
  assert.match(text, /단계 2건 · 실패 1\n평균 44ms \(1건\)/)
  assert.equal((await fixture([end])).text, persisted(text))
})

test("only completed text is inspected for blank/echo; no sensitive values in SQLite, keys or report", async () => {
  const secret = "private-api-key"
  const msg = { assistantMessageID: "private-message" }
  const tool = { ...msg, id: "private-tool" }
  const events = [
    session("private-session", "private-parent"),
    event("step.started", 10, {
      ...msg,
      started: 1,
      agent: secret,
      model: { id: secret, providerID: secret, variant: secret },
    }),
    event("tool.input.started", 11, { ...tool, name: secret }),
    event("tool.called", 12, tool),
    event("tool.failed", 13, tool),
    event("step.failed", 14, msg),
    event("execution.failed", 15),
  ]
  for (const item of events) {
    for (const key of [
      "input",
      "content",
      "error",
      "native",
      "metadata",
      "files",
      "rawFinish",
      "title",
      "slug",
      "output",
      "text",
    ]) {
      Object.defineProperty(item.data, key, {
        get() {
          throw new Error(secret)
        },
      })
    }
  }
  const { text, subscribed } = await fixture(events, {
    check: async () => {
      for (const suffix of ["-wal", "-shm"]) assert.equal(statSync(file + suffix).mode & 0o777, 0o600)
    },
  })
  assert.equal(rows().length, 3)
  assert.match(text, /#[a-f0-9]{10}/)
  assert.doesNotMatch(readFileSync(file, "latin1") + text, /private/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.deepEqual(
    subscribed.filter(type => /text|reasoning|prompt|input\.delta/.test(type)),
    ["session.text.ended"],
  )
})

test("delivery probe appends its challenge to the newest message and leaves system and earlier content unchanged", async () => {
  const request = {
    sessionID: "private-session",
    system: [{ type: "text", text: "## Simplicity and scope" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "earlier question" }] },
      { role: "assistant", content: [{ type: "text", text: "earlier answer" }] },
      { role: "user", content: [{ type: "text", text: "HARNESS_DELIVERY_PROBE_V1" }] },
    ],
  }
  const message = { assistantMessageID: "a" }
  const reply = event("text.ended", 2, message)
  const other = event("text.ended", 2, { ...message, sessionID: "other" })
  let nonce!: string
  const { text } = await fixture([
    event("step.started", 1, { ...message, agent: "solo", model }),
    event("step.started", 1, { ...message, sessionID: "other", agent: "solo", model }),
    async (_, hooks) => {
      const systemBefore = structuredClone(request.system)
      const ordinaryMessages = [
        { role: "user", content: [{ type: "text", text: "ordinary request" }] },
        { role: "assistant", content: [{ type: "text", text: "ordinary answer" }] },
      ]
      const ordinary = { ...request, system: structuredClone(request.system), messages: structuredClone(ordinaryMessages) }
      await hooks.get("context")!(ordinary)
      assert.deepEqual(ordinary.system, systemBefore)
      assert.deepEqual(ordinary.messages, ordinaryMessages)
      assert.deepEqual(request.system, systemBefore)

      const before = structuredClone(request.messages)
      await hooks.get("context")!(request)
      assert.deepEqual(request.system, systemBefore)
      assert.equal(request.messages.length, before.length)
      assert.deepEqual(request.messages.slice(0, -1), before.slice(0, -1))
      const previous = before.at(-1)!
      const current = request.messages.at(-1)!
      assert.equal(current.role, "user")
      assert.deepEqual(current.content.slice(0, -1), previous.content)
      assert.equal(current.content.length, previous.content.length + 1)
      nonce = current.content.at(-1)!.text!.match(/harness-[0-9a-f]{24}/)![0]!
      assert.ok(JSON.stringify(request.messages).includes(nonce))
      assert.ok(!JSON.stringify(request.system).includes(nonce))
      reply.data.text = other.data.text = nonce
    },
    other,
    reply,
    ...["other", "private-session"].flatMap(sessionID => [
      event("step.ended", 3, { ...message, sessionID, finish: "stop" }),
      event("execution.succeeded", 4, { sessionID }),
    ]),
  ])
  assert.match(text, /공통 지침 표식 있음 2 · 없음 0 · 전달 확인 1\/1/)
  assert.ok(!(text + readFileSync(file, "latin1")).includes(nonce))
})

test("blank stop, native exhaustion and visible output are distinct; no extra model request", async () => {
  const msg = { assistantMessageID: "a" }
  const events = (part: SessionEvent[], finish = "stop") => [
    event("step.started", 1, { ...msg, model, agent: "worker" }),
    ...part,
    event("step.ended", 3, { ...msg, finish }),
  ]
  const { text } = await fixture([
    ...events([event("text.ended", 2, { ...msg, text: " \n " })]),
    ...events([event("text.ended", 2, { ...msg, text: "private output" })]),
    ...events([event("tool.called", 2, { ...msg, id: "tool" })]),
    ...events([], "length"),
    event("step.failed", 4, msg),
    event("execution.interrupted", 5),
    ...events([]),
    event("execution.failed", 6, { error: { type: "empty-response" } }),
  ])
  assert.match(text, /빈 응답 단계 2 · 호스트 재시도 소진 1/)
  assert.doesNotMatch(text + readFileSync(file, "latin1"), /private output/)
})

test("check observations follow the worker and never upgrade a self-reported result", async () => {
  const task = "ses_worker"
  const { text } = await fixture([
    session("ses_lead"),
    session(task, "ses_lead"),
    ...step(task, "worker", 10, 0),
    async (mark, hooks) => {
      const after = hooks.get("execute.after")!
      const shell = (command: string, exit: number, sessionID = task) =>
        after({
          tool: "shell",
          agent: "worker",
          sessionID,
          input: { command },
          status: "completed",
          result: { metadata: { status: "completed", exit } },
        })
      await shell("npm run build", 0)
      await after({ tool: "patch", sessionID: task, agent: "worker", status: "completed" })
      await shell("npm test -- private-path", 1)
      await shell("npm test", 0, "ses_other")
      await shell("npm run lint || true", 0)
      await shell("pnpm typecheck", 0)
      assert.ok(await mark("lead", "ses_lead", task, "success"))
      assert.ok(await mark("lead", "ses_lead", task, "success"))
    },
  ])
  assert.match(text, /보고 success · 종료 코드 test=1, typecheck=0/)
  assert.equal(text.match(/보고 success/g)!.length, 1)
  assert.doesNotMatch(text + readFileSync(file, "latin1"), /private-path|build=0|lint=0/)
})

test("Intelligence is opt-in and analyzes only new finals, never history or replays", async () => {
  const lead = "ses_private_lead"
  const old = "ses_private_old"
  const worker = "ses_private_worker"
  const calls: { prompt: string; model: object }[] = []
  const pending = Promise.withResolvers<{ text: string }>()
  const experimental: Options["experimental"] = {
    generate: {
      text: async input => {
        calls.push(input)
        return pending.promise
      },
    },
  }
  const off = await fixture([session(lead), session(old, lead), ...step(old, "worker", 1, 0)], {
    experimental,
    record: async mark => assert.ok(await mark("lead", lead, old, "success")),
  })
  assert.doesNotMatch(off.text, /Intelligence/)
  assert.deepEqual(rows("SELECT * FROM analysis_v1"), [])
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "1")
  await fixture(
    [
      session(worker, lead),
      ...step(worker, "worker", 20, 0),
      session("ses_review", lead),
      async (mark, hooks) => {
        assert.ok(await mark("lead", lead, old, "success"))
        assert.ok(await mark("reviewer", "ses_review", worker, "changes_required", { lesson: "tests" }))
        assert.ok(await mark("lead", lead, worker, "rework"))
        const after = hooks.get("execute.after")
        assert.ok(after)
        await after({
          tool: "shell",
          agent: "worker",
          sessionID: worker,
          input: { command: "npm test -- private-path" },
          status: "completed",
          result: { content: "private-output", metadata: { status: "completed", exit: 7 } },
        })
        assert.ok(await mark("lead", lead, worker, "success"))
        assert.ok(await mark("lead", lead, worker, "success"))
      },
    ],
    {
      experimental,
      check: async summary => {
        await vi.waitFor(() => assert.equal(calls.length, 1))
        assert.match(await summary({}), /분석 중 1/)
        const [call] = calls
        assert.ok(call)
        assert.deepEqual(call.model, { providerID: "opencode-go", id: "deepseek-v4.1-flash" })
        assert.doesNotMatch(call.prompt, /private|ses_|[0-9a-f]{10}|npm test|gpt-5/)
        assert.deepEqual(JSON.parse(call.prompt.split("\n").at(-1) ?? ""), {
          version: 1,
          role: "worker",
          final: "success",
          reason: null,
          reworks: 1,
          reviewPasses: 0,
          changesRequired: 1,
          inconclusive: 0,
          latestReviewTopic: "tests",
          observedCheckKinds: 1,
          nonzeroLastExits: 1,
          recentSameRole: { tasks: 0, withNonzeroLastExit: 0, withRework: 0 },
        })
        pending.resolve({ text: '```json\n{"focus":"checks","suggestion":"검사 실패 원인을 확인하세요."}\n```' })
        await vi.waitFor(async () =>
          assert.match(await summary({}), /완료 1.*\n누적 제안: 검사 결과 1.*\n.*\n.*검사 실패 원인/),
        )
      },
    },
  )
  assert.equal(rows("SELECT * FROM analysis_v1").length, 1)
  assert.match((await fixture([], { experimental })).text, /검사 실패 원인/)
  assert.doesNotMatch(
    (await fixture([], { experimental, scope: { ...location, workspaceID: "other" } })).text,
    /검사 실패 원인/,
  )
  assert.equal(calls.length, 1)
  await fixture(Array.from({ length: 128 }, (_, i) => session(`new-${i}`, undefined, 500 + i)))
  assert.deepEqual(rows("SELECT * FROM analysis_v1"), [])
})

test("Intelligence spends no quota on clean successes and keeps provider errors out of storage", async () => {
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "1")
  const lead = "ses_lead"
  const worker = "ses_worker"
  let calls = 0
  const experimental: Options["experimental"] = {
    generate: {
      async text() {
        calls++
        throw new Error("private-provider-failure")
      },
    },
  }
  await fixture([session(lead), session(worker, lead), ...step(worker, "worker", 1, 0)], {
    experimental,
    record: async mark => assert.ok(await mark("lead", lead, worker, "success")),
    check: async summary => {
      await vi.waitFor(async () => assert.match(await summary({}), /신호 없음 1/))
      assert.equal(calls, 0)
    },
  })
  await fixture([session("ses_failure", lead), ...step("ses_failure", "worker", 10, 0)], {
    experimental,
    record: async mark => assert.ok(await mark("lead", lead, "ses_failure", "failed")),
    check: async summary => {
      await vi.waitFor(() => assert.equal(calls, 1))
      assert.match(await summary({}), /대기 1 · 분석 중 0/)
      const [row] = rows<{ due: number; created: number }>("SELECT due,created FROM analysis_v1 WHERE state='pending'")
      assert.ok(row && row.due - row.created >= 60_000)
    },
  })
  assert.doesNotMatch(readFileSync(file, "latin1"), /private-provider-failure/)
})

test("Intelligence aborts on unload, resumes Solo from SQLite and rejects unsupported or malformed advice", async () => {
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "1")
  const sessionID = "ses_private_solo"
  let signal: AbortSignal | undefined
  const prompts: string[] = []
  await fixture([session(sessionID)], {
    permission: { async assert() {} },
    experimental: {
      generate: {
        async text(input, options) {
          prompts.push(input.prompt)
          signal = options.signal
          await once(signal, "abort")
          return { text: '{"focus":"blocked","suggestion":"늦은 응답"}' }
        },
      },
    },
    check: async (_, tools) => {
      const ctx = { sessionID, agent: "solo", messageID: "private-msg", id: "call" }
      const tool = tools.get("harness_solo")
      assert.ok(tool)
      const run = (await tool.execute({ action: "start" }, ctx)).content.slice(5)
      assert.deepEqual(rows("SELECT * FROM analysis_v1"), [])
      const result = await tool.execute({ action: "blocked", reason: "permission", run, reviews: [] }, ctx)
      assert.equal(result.content, "Recorded.")
      await vi.waitFor(() => assert.ok(signal))
      assert.ok(!signal?.aborted)
    },
  })
  assert.ok(signal?.aborted)
  assert.match(prompts.join(""), /"role":"solo","final":"blocked","reason":"permission"/)
  assert.equal(rows("SELECT state FROM analysis_v1")[0]?.state, "running")
  for (const text of [
    '{"focus":"rework","suggestion":"잘못된 제안"}',
    '{"focus":"blocked","suggestion":"누출","extra":"private-field"}',
    "not valid JSON",
  ]) {
    const db = new DatabaseSync(file)
    // Replay the expired first lease independently for each invalid response.
    db.exec("UPDATE analysis_v1 SET state='running',attempts=1,due=0")
    db.close()
    await fixture([], {
      experimental: { generate: { text: async () => ({ text }) } },
      check: async summary => {
        await vi.waitFor(() => assert.equal(rows("SELECT state FROM analysis_v1")[0]?.state, "failed"))
        assert.equal(rows("SELECT attempts FROM analysis_v1")[0]?.attempts, 2)
        assert.match(await summary({}), /분석 중 0 · 완료 0 · 실패 1/)
      },
    })
  }
  assert.equal(rows("SELECT suggestion FROM analysis_v1")[0]?.suggestion, null)
  assert.doesNotMatch(readFileSync(file, "latin1"), /private-field/)
})

test("context mode withholds suspect fields locally, rechecks stored traces and isolates Solo runs", async () => {
  const { trace, decodeTrace, safeField }: typeof import("../src/trace.js") = await import(join(root, "dist/trace.js"))
  for (const detail of [
    "Name: Jane Doe",
    "이름: 홍길동",
    "tel: 010 1234 5678",
    "a@b.co",
    "pwd letmein",
    "Basic dXNlcjpwYXNz",
    "GAPS: key: abcdefghijk",
    "access code 1234",
    "FINDINGS: found wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "src/a.ts,/home/alice/x.ts",
    "[/home/alice/x.ts]",
    "src/x.ts→/home/alice/x.ts",
    "sk-proj-demoDemoDemo",
    "FINDINGS: /private/log",
    "auth/.env.local",
    "my/credentials.json",
    "db/secret.key",
    "src/store.key:12:8",
    "See src/store.key:12.",
    "src/store.key:12-15",
    "https://test.invalid/foo",
    "ses_private",
    "zero\u200bwidth",
    "newline\nanother line",
    "x".repeat(241),
  ]) {
    assert.equal(safeField(detail), false, detail)
    assert.equal(decodeTrace(JSON.stringify([{ kind: "task", detail }])), undefined)
  }
  assert.ok(safeField("packages/server/src/features/conversation/history/entries.ts"))
  assert.deepEqual(decodeTrace('[{"kind":"read","detail":"src/demo.ts","extra":"raw"}]'), [
    { kind: "read", detail: "src/demo.ts" },
  ])
  const local = trace(temp, temp)
  const id = "ses_solo"
  const key = createHash("sha256")
    .update(JSON.stringify([id]))
    .digest("hex")
  local.prompt(id, "## TASK T1 | app | copied user prompt")
  local.start(key, "a")
  local.prompt(id, "## TASK T2 | app | another user prompt")
  assert.deepEqual(local.snapshot(key, "a"), [])
  assert.equal(local.snapshot(key, "b"), undefined)
  local.finish(key)
  assert.equal(local.snapshot(key, "a"), undefined)
})

test("context mode links only authorized handoffs, filters before storage and validates citations", async () => {
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "context")
  const parent = "ses_parent"
  const worker = "ses_worker"
  const reviewer = "ses_reviewer"
  const message = (sessionID: string, at: number, text: string) =>
    event("text.ended", at, { sessionID, assistantMessageID: `private-${at}`, text })
  const calls: string[] = []
  const brief = `## TASK T1 | /home/private/app | Fix label whitespace
- WRITE_SCOPE: \`src/label.ts\`
- AC1: Trim spaces | run unit tests
- AC2: key sk-secretCanaryValue123
- AC3: contact canary@example.org
- AC4: 010-1234-5678
- AC5: /home/private/profile.ts
- AC6: .env.production
- AC7: bearer tiny
- AC8: password is \`hunter\`
- CONTEXT: raw customer input
\`\`\`
- AC9: fenced content
\`\`\``
  await fixture(
    [
      session(parent),
      session(worker, parent),
      session(reviewer, parent),
      async (_, hooks) => {
        const prompt = hooks.get("prompt")
        assert.ok(prompt)
        await prompt({ sessionID: worker, prompt: { text: brief } })
      },
      step(worker, "worker", 10, 0)[0],
      async (_, hooks) => {
        const after = hooks.get("execute.after")
        assert.ok(after)
        const base = { agent: "worker", sessionID: worker, status: "completed" }
        const result = { content: [{ type: "text", text: "sensitive-code".repeat(60) }] }
        const input = { path: join(temp, "app/src/label.ts") }
        await after({ ...base, tool: "read", input, result })
        await after({ ...base, tool: "read", input, result })
        await after({ ...base, tool: "read", input: { path: join(temp, ".ssh/id_rsa") }, result })
        await after({ ...base, tool: "edit", input: { ...input, newString: "secret-body" }, result })
        await after({
          ...base,
          tool: "shell",
          input: { command: "npm test -- private-arg" },
          result: {
            content: [{ type: "text", text: "TS2345 private-log" }],
            metadata: { status: "completed", exit: 1 },
          },
        })
      },
      message(worker, 10, "## RESULT T1 DONE | clean → src/label.ts\n- AC1: PASS\n- RISKS: api_key=canary"),
      step(worker, "worker", 10, 0)[1],
      async (_, hooks) => {
        const prompt = hooks.get("prompt")
        assert.ok(prompt)
        await prompt({ sessionID: reviewer, prompt: { text: `## REVIEW R1\n- OUTCOME_TASK: ${worker}` } })
      },
      step(reviewer, "reviewer", 20, 0)[0],
      async mark => {
        assert.ok(await mark("reviewer", reviewer, worker, "changes_required", { lesson: "tests" }))
      },
      message(
        reviewer,
        20,
        "## REVIEW_RESULT R1 CHANGES_REQUIRED\n- FINDINGS:  \n  - Missing blank label test at `src/label.ts:12`\n  - key: canary\n- OTHER:\n  - unrelated",
      ),
      step(reviewer, "reviewer", 20, 0)[1],
      async (mark, hooks) => {
        assert.ok(await mark("lead", parent, worker, "rework"))
        const prompt = hooks.get("prompt")
        assert.ok(prompt)
        await prompt({ sessionID: worker, prompt: { text: "## REWORK T1\n- DELTA: Cover blank labels" } })
        await prompt({ sessionID: reviewer, prompt: { text: "## REVIEW R2" } })
      },
      step(reviewer, "reviewer", 30, 0)[0],
      message(reviewer, 30, "## REVIEW_RESULT R2 PASS | unrelated"),
      step(reviewer, "reviewer", 30, 0)[1],
    ],
    {
      record: async mark => assert.ok(await mark("lead", parent, worker, "success")),
      experimental: {
        generate: {
          async text({ prompt }) {
            calls.push(prompt)
            return { text: '{"focus":"handoff","suggestion":"공백 입력 회귀 검사를 추가하세요.","evidence":[1,11]}' }
          },
        },
      },
      check: async summary => {
        await vi.waitFor(() => assert.equal(calls.length, 1))
        const [row] = rows<{ events: string; evidence: string }>("SELECT * FROM analysis_context_v1")
        assert.ok(row)
        assert.doesNotMatch(
          calls[0] + row.events,
          /ses_|profile.ts|canary|fenced|private|customer|sensitive-code|secret-body|\.ssh|unrelated|hunter|tiny|5678|\.env/i,
        )
        const events = JSON.parse(row.events)
        assert.equal(
          events.map((e: { kind: string }) => e.kind).join(" "),
          "task task task read repeat edit check result result review review rework rework",
        )
        assert.equal(events[1].detail, "WRITE_SCOPE: src/label.ts")
        assert.equal(events[3].detail, "app/src/label.ts")
        assert.equal(events[6].detail, "test 1 TS2345")
        assert.equal(row.evidence, "[1,11]")
        assert.match(calls.join(""), /Fix label whitespace.*Missing blank label test.*Cover blank labels/)
        const report = await summary({})
        assert.match(report, /인계 · 공백 입력 회귀 검사를 추가하세요\.\n {2}\[1\] task · T1 \| Fix label whitespace/)
        assert.match(report, /\[11\] review · FINDINGS: Missing blank label test at src\/label.ts:12/)
        assert.doesNotMatch(report, /Cover blank labels|app\/src\/label.ts/)
      },
    },
  )
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "1")
  assert.doesNotMatch((await fixture([])).text, /Fix label whitespace|Missing blank label test/)
  await fixture(Array.from({ length: 128 }, (_, i) => session(`new-${i}`, undefined, 500 + i)))
  assert.deepEqual(rows("SELECT * FROM analysis_context_v1"), [])
})

test("context mode analyzes recovered checks and waits for two repeat events", async () => {
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "context")
  const parent = "ses_parent"
  const workers = ["ses_recovered", "ses_once", "ses_twice"]
  const prompts: string[] = []
  await fixture(
    [
      session(parent),
      ...workers.flatMap(id => [session(id, parent), ...step(id, "worker", 1, 0)]),
      async (mark, hooks) => {
        const after = hooks.get("execute.after")
        assert.ok(after)
        for (const [index, sessionID] of workers.entries()) {
          const base = { sessionID, agent: "worker", status: "completed" }
          const input = { path: join(temp, "app/src/demo.ts") }
          if (index === 0) {
            for (const exit of [1, 0]) {
              if (!exit) await after({ ...base, tool: "edit", input, result: {} })
              await after({
                ...base,
                tool: "shell",
                input: { command: "npm test" },
                result: { metadata: { status: "completed", exit } },
              })
            }
          } else {
            for (let i = 0; i <= index; i++)
              await after({ ...base, tool: "read", input, result: { content: "x".repeat(600) } })
          }
          assert.ok(await mark("lead", parent, sessionID, "success"))
        }
      },
    ],
    {
      experimental: {
        generate: {
          async text({ prompt }) {
            prompts.push(prompt)
            return {
              text: prompt.includes('"kind":"check"')
                ? '{"focus":"checks","suggestion":"실패 사례를 회귀 검사에 포함하세요.","evidence":[1,3]}'
                : '{"focus":"exploration","suggestion":"같은 조회 결과를 재사용하세요.","evidence":[2,3]}',
            }
          },
        },
      },
      check: async summary => {
        await vi.waitFor(async () => assert.match(await summary({}), /완료 2 · 실패 0 · 신호 없음 1/))
        assert.equal(prompts.length, 2)
        assert.match(prompts.join("\n"), /"nonzeroLastExits":0.*test 1.*"edit".*test 0/)
        assert.match(await summary({}), /\[1\] check · test 1\n {2}\[3\] check · test 0/)
      },
    },
  )
})

test("context mode keeps the brief through many edits and accepts no suggestion without retry", async () => {
  const parent = "ses_parent"
  const worker = "ses_worker"
  const prompts: string[] = []
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "context")
  await fixture(
    [
      session(parent),
      session(worker, parent),
      ...step(worker, "worker", 1, 0),
      async (_, hooks) => {
        const prompt = hooks.get("prompt")
        const after = hooks.get("execute.after")
        assert.ok(prompt && after)
        await prompt({ sessionID: worker, prompt: { text: "## TASK T1 | app | whitespace\n- AC1: Trim labels" } })
        for (let i = 0; i < 30; i++)
          await after({
            tool: "edit",
            agent: "worker",
            sessionID: worker,
            status: "completed",
            input: { path: join(temp, `app/src/edit-${i}.ts`) },
            result: {},
          })
      },
    ],
    {
      record: async mark => assert.ok(await mark("lead", parent, worker, "failed")),
      experimental: {
        generate: {
          async text({ prompt }) {
            prompts.push(prompt)
            return { text: '{"focus":"none","suggestion":"","evidence":[]}' }
          },
        },
      },
      check: async () => {
        await vi.waitFor(() => assert.equal(rows("SELECT state FROM analysis_v1")[0]?.state, "done"))
        assert.equal(prompts.length, 1)
        const trace = JSON.parse(prompts.join("").split("\n").at(-1) ?? "").trace
        assert.equal(trace.length, 24)
        assert.equal(trace[1].detail, "AC1: Trim labels")
        assert.equal(trace.at(-1).detail, "app/src/edit-29.ts")
        assert.equal(rows("SELECT attempts FROM analysis_v1")[0]?.attempts, 1)
      },
    },
  )
})

test("context mode rejects invented evidence and a numeric restart never forwards queued text", async () => {
  const parent = "ses_parent"
  const worker = "ses_worker"
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "context")
  await fixture(
    [
      session(parent),
      session(worker, parent),
      async (_, hooks) => {
        const prompt = hooks.get("prompt")
        assert.ok(prompt)
        await prompt({ sessionID: worker, prompt: { text: "## TASK T1 | app | internal context" } })
      },
      ...step(worker, "worker", 1, 0),
    ],
    {
      record: async mark => assert.ok(await mark("lead", parent, worker, "failed")),
      experimental: {
        generate: {
          text: async () => ({ text: '{"focus":"failed","suggestion":"근거 없음","evidence":[99]}' }),
        },
      },
      check: async () => {
        await vi.waitFor(() => assert.equal(rows("SELECT state FROM analysis_v1")[0]?.state, "failed"))
        assert.equal(rows("SELECT attempts FROM analysis_v1")[0]?.attempts, 1)
        assert.equal(rows("SELECT evidence FROM analysis_context_v1")[0]?.evidence, null)
      },
    },
  )
  const db = new DatabaseSync(file)
  db.exec("UPDATE analysis_v1 SET state='pending',due=0,attempts=0")
  db.close()
  vi.stubEnv("OPENCODE_HARNESS_INTELLIGENCE", "1")
  const prompts: string[] = []
  await fixture([], {
    experimental: {
      generate: {
        async text({ prompt }) {
          prompts.push(prompt)
          return { text: '{"focus":"none","suggestion":""}' }
        },
      },
    },
    check: async () => {
      await vi.waitFor(() => assert.equal(rows("SELECT state FROM analysis_v1")[0]?.state, "done"))
      assert.equal(prompts.length, 1)
      assert.doesNotMatch(prompts.join(""), /internal context|"trace"/)
    },
  })
})

test("analysis leases serialize consumers, fence stale completions and bound crash recovery", async () => {
  const { analysisStore, enqueue }: typeof import("../src/intelligence.js") = await import(
    join(root, "dist/intelligence.js")
  )
  const lead = "ses_lead"
  const worker = "ses_worker"
  const other = "ses_other"
  await fixture(
    [
      session(lead),
      session(worker, lead),
      ...step(worker, "worker", 10, 0),
      session(other, lead),
      ...step(other, "worker", 20, 0),
    ],
    {
      record: async mark => {
        assert.ok(await mark("lead", lead, worker, "rework"))
        assert.ok(await mark("lead", lead, worker, "success"))
        assert.ok(await mark("lead", lead, other, "success"))
      },
    },
  )
  const first = new DatabaseSync(file)
  const second = new DatabaseSync(file)
  try {
    const [one, two] = rows<{ scope: string; session: string }>(
      "SELECT scope,session FROM task_owners ORDER BY started",
    )
    assert.ok(one && two)
    const { scope, session: key } = one
    const a = analysisStore(first, scope)
    const b = analysisStore(second, scope)
    enqueue(first, scope, key, "", [1])
    const initial = a.claim(1)
    assert.ok(initial)
    enqueue(first, scope, two.session, "", [])
    first.exec("UPDATE analysis_v1 SET created=created+1 WHERE state='pending'")
    assert.equal(b.claim(2), undefined)
    const retry = b.claim(90_001)
    assert.ok(retry)
    a.settle(initial.job, 90_002, { focus: "checks", suggestion: "오래된 결과" })
    assert.match(b.report(), /분석 중 1/)
    b.settle(retry.job, 90_003, { focus: "none", suggestion: "" })
    assert.doesNotMatch(a.report(), /오래된 결과/)
    enqueue(first, scope, key, "", [])
    const next = a.claim(100_000)
    assert.ok(next)
    assert.deepEqual(next.data?.recentSameRole, { tasks: 1, withNonzeroLastExit: 1, withRework: 1 })
    assert.ok(b.claim(190_000))
    assert.ok(a.claim(280_000))
    assert.equal(b.claim(370_000), undefined)
    assert.equal(a.next(), undefined)
    assert.match(a.report(), /완료 1 · 실패 1/)
  } finally {
    first.close()
    second.close()
  }
})

test("only explicit recovery after same-session compaction failure supplies one bounded local summary", async () => {
  const sessionID = "private-session"
  const calls: SessionInput[] = []
  const request: Compaction = {
    sessionID,
    messages: ["user", "tool", "assistant", "user"].map((role, i) => ({
      role,
      content: [
        { type: "reasoning", text: "private-thought" },
        { type: "text", text: role + i + "x".repeat(5000) },
      ],
    })),
  }
  const failed = (type: string) => event("compaction.failed", 1, { error: { type } })
  const { text } = await fixture(
    [
      failed("aborted"),
      failed("compaction.interrupted"),
      async (_, hooks, commands) => {
        const run = commands.get("harness-recover")!.execute
        await assert.rejects(run({ sessionID }))
        await hooks.get("compaction")!(request)
        assert.equal(request.result, undefined)
      },
      failed("compaction.failed"),
      async (_, hooks, commands) => {
        const run = commands.get("harness-recover")!.execute
        await assert.rejects(run({ sessionID: "other" }))
        await run({ sessionID })
        await assert.rejects(run({ sessionID }))
        const compact = hooks.get("compaction")!
        await compact({ ...request, sessionID: "other" })
        await compact(request)
        assert.match(request.result!.summary, /user0xxx.*"latest":"user3xxx.*assistant2xxx/)
        assert.doesNotMatch(request.result!.summary, /private-thought|tool1xxx/)
        assert.ok(request.result!.summary.length < 2200)
        const again: Compaction = { sessionID, messages: request.messages }
        await compact(again)
        assert.equal(again.result, undefined)
        await assert.rejects(run({ sessionID }))
      },
    ],
    {
      host: {
        async compact(input) {
          calls.push(input)
        },
      },
    },
  )
  assert.deepEqual(calls, [{ sessionID }])
  assert.match(text, /압축 실패 1 · 로컬 요약 제공 1/)
  assert.doesNotMatch(text + readFileSync(file, "latin1"), /private-thought|user[03]xxx/)
})

test("a local recovery summary skips the compaction pruner and keeps oversized results", async () => {
  const sessionID = "private-session"
  const oversized = "z".repeat(10_000)
  const request: Compaction = {
    sessionID,
    messages: [
      { role: "user", content: [{ type: "text", text: "private task" }] },
      {
        role: "tool",
        content: [{ type: "tool-result", id: "big", name: "bash", result: { type: "text", value: oversized } }],
      },
    ],
  }
  await fixture(
    [
      event("compaction.failed", 1, { error: { type: "context-overflow" } }),
      async (_, hooks, commands) => {
        await commands.get("harness-recover")!.execute({ sessionID })
        await hooks.get("compaction")!(request)
        assert.match(request.result!.summary, /private task/)
        const content = (request.messages[1] as { content: { result?: { value?: unknown } }[] }).content[0]?.result?.value
        assert.equal(content, oversized)
      },
    ],
    {
      host: {
        async compact() {},
      },
      check: async summary => {
        const text = await summary({})
        assert.doesNotMatch(text, /압축 요청 도구 결과 prune/)
      },
    },
  )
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
      tool: { async transform() {}, async hook() {} },
      session: { async hook() {} },
      rpc: { async register(_, handlers) { summary = handlers.summary } },
      event: { async *subscribe() {} },
    })
    console.log(await summary({}))
    await close()
    sources.dispose()
  `
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", script, root], {
    cwd: sibling,
    env: { HOME: temp, XDG_DATA_HOME: "", TMPDIR: temp },
  })
  assert.match(stdout, /실행 종료 1건 · 실패 1/)
  for (const path of [join(temp, ".local"), process.env.XDG_DATA_HOME!, join(sibling, "data")])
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
    fixture([
      start,
      event("step.first-token", at + 305, msg),
      end,
      event("tool.input.started", at + 10, { ...tool, name: "read" }),
      success,
    ]),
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
      event("execution.succeeded", 1),
      () => lock.exec("ROLLBACK"),
      event("execution.failed", 2),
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
  const fails = async () =>
    assert.match((await fixture([event("execution.failed", 1)])).text, /저장된 통계를 읽지 못했습니다/)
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
  assert.ok(!existsSync(process.env.XDG_DATA_HOME!))
})

const migrate = () => promisify(execFile)(process.execPath, ["scripts/migrate-h2.ts"], { cwd: root })

test("the whole local data tree and SQLite sidecars are excluded from Git", () => {
  const rules = readFileSync(".gitignore", "utf8").split(/\r?\n/)
  for (const rule of ["/data/", "*.db", "*.db-*"]) assert.ok(rules.includes(rule))
})

async function legacy() {
  // H2 and H3 use the same schema. Move only our closed fixture file.
  await fixture([event("execution.succeeded", 1)])
  const old = join(process.env.XDG_DATA_HOME!, "opencode-harness")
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
    assert.equal(old.prepare("SELECT status FROM samples").get()!.status, "failed")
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
    const output = error as Error & { stdout: string; stderr: string }
    assert.doesNotMatch(output.stdout + output.stderr, /private-string/)
    return true
  })
  assert.ok(!existsSync(file))
})
