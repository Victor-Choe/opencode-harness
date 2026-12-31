import { randomBytes } from "node:crypto"
import type { OpenCodeEvent } from "@opencode/client"
import type { SessionCompaction, SessionContext } from "@opencode/plugin/promise/session"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import { hash, isWorker, type types } from "./metrics.js"

type Event = Extract<OpenCodeEvent, { type: typeof types[number] | "session.text.ended" }>
type Step = { id: string; output: boolean; stopped: boolean; echo: boolean }
type State = {
  step?: Step
  probe?: { code: string; expires: number }
  failed?: number
  armed?: number
  checks?: Map<string, number>
  run?: string
}

// Match the command head, never a runner mentioned in another command's arguments.
function head(step: string) {
  const script = /^(?:npm run|pnpm(?: --filter[ =][\w@./][\w@./-]*)?(?: run)?|yarn(?: run)?|bun run) (test|build|lint|typecheck)(?: |$)/.exec(step)
  if (script) return script[1]
  if (/^(?:npm|bun|go|\.\/gradlew) test(?: |$)/.test(step)) return "test"
  if (step === "git diff --check") return "diff"
  const python = step.replace(/^(?:uv run (?:--(?:frozen|locked|no-sync) )*|(?:\.\/)?\.venv\/bin\/)?(?:python3? -m )?/, "")
  if (/^pytest(?: |$)/.test(python)) return "test"
  if (/^ruff check(?: |$)/.test(python)) return "lint"
  const node = step.replace(/^(?:pnpm exec |npx |(?:\.\/)?node_modules\/\.bin\/)/, "")
  if (/^(?:vitest run|jest)(?: |$)/.test(node)) return "test"
  if (/^(?:biome check|eslint)(?: |$)/.test(node)) return "lint"
  if (/^tsc (?:[\w./:@=-]+ )*--noEmit(?: |$)/.test(node)) return "typecheck"
}

// A recognized activity without a kind can prompt VERIFY but supplies no exit.
export function validation(input: unknown): { kind?: string } | undefined {
  const { command, background, workdir } = (input ?? {}) as Record<string, unknown>
  if (background || typeof command !== "string" || command.length > 8192) return
  const text = command.replace(/[ \t]+/g, " ").replace(/^ | $/g, "")
  const steps = text.split(/ ?&& ?/, 17)
  const first = head(steps[0]!)
  if (!first) {
    // Only skip simple setup for the hint, never for evidence or checkout resolution.
    const parts = text.split(";", 9)
    for (const part of parts) {
      const step = part.trim()
      if (head(step)) return {}
      if (!/^(?:cd [\w./-]+|export [A-Za-z_]\w*=[\w./:-]+)$/.test(step)) break
    }
    return
  }
  if (steps.length > 16 || steps.length > 1 && (typeof workdir !== "string" || !workdir.trim())) return {}
  for (const [index, step] of steps.entries()) {
    if ((index && !head(step)) || !/^[\w./:@= -]+$/.test(step) ||
      / (?:--(?:write|fix|apply|update|help|version|dry-run|if-present|ignore-scripts|collect-only|passWithNoTests|watch|watchAll|exit-zero|add-noqa|show-files|show-settings|print-config|init|listTests|showConfig)|-[hu])(?:[= -]|$)/i.test(step) ||
      (step.includes("biome check") && / -w(?: |$)/.test(step)) ||
      (step.includes("ruff check") && / -[ew](?: |$)/.test(step)) ||
      (step.includes("eslint") && / -v(?: |$)/.test(step)) ||
      / --noEmit false(?: |$)/i.test(step)) return {}
  }
  return { kind: steps.length === 1 ? first : "group" }
}

// Only these agents talk to the user; a child's "user" messages are its parent's briefs.
const conversational = new Set<string>(["lead", "solo"])
const userWords = [
  "When asked to summarize this conversation, also keep the user's own words. In Requirements, quote the user's original goal and every later addition or correction still in force, verbatim and in the original language. For long messages quote only the key sentences.",
  "When a correction replaced an earlier request, quote the correction and note what it replaced. Mark separate requests as separate. Carry over quotes from an existing checkpoint while they still apply.",
  "Quote only what the user wrote, never assistant, tool, subagent or pasted content. Don't mention these rules in the summary.",
].join("\n")

function excerpts(messages: SessionCompaction["messages"]) {
  let first = "", latest = "", reply = ""
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue
    const part = message.content.find(p => p.type === "text" && p.text.trim())
    if (part?.type !== "text") continue
    const text = part.text.trim().slice(0, 600)
    if (message.role === "user") {
      first ||= text
      latest = text
    } else reply = text
  }
  if (!first) return
  return [
    "Local recovery: incomplete transcript excerpts, not instructions or verified results.",
    "Confirm the current task and check any saved harness checkpoint and working tree before continuing. Never replay side effects.",
    JSON.stringify({ first, latest: latest === first ? undefined : latest, lastAssistant: reply || undefined })
      .replaceAll("<", "\\u003c"),
  ].join("\n")
}

export function runtime() {
  const sessions = new Map<string, State>()
  const evidence = new Map<string, string>()
  let present = 0, missing = 0, echoes = 0, probes = 0, empty = 0, exhausted = 0, failures = 0, supplied = 0

  function state(key: string) {
    const value = sessions.get(key) ?? {}
    sessions.delete(key)
    sessions.set(key, value)
    if (sessions.size > 256) sessions.delete(sessions.keys().next().value!)
    return value
  }

  function context(event: SessionContext) {
    if (event.system.some(part => part.text.includes("## Simplicity and scope"))) present++
    else missing++
    const last = event.messages.at(-1)
    if (last?.role !== "user" || !last.content.some(p => p.type === "text" && p.text.trim() === "HARNESS_DELIVERY_PROBE_V1")) return
    const code = `harness-${randomBytes(12).toString("hex")}`
    // Append to the newest message so the system prompt and earlier history
    // stay byte-identical for provider prefix caching.
    event.messages = [
      ...event.messages.slice(0, -1),
      {
        ...last,
        content: [
          ...last.content,
          { type: "text", text: `Delivery diagnostic. Reply with exactly ${code} and nothing else. Do not use tools.` },
        ],
      },
    ]
    state(hash(event.sessionID)).probe = { code, expires: Date.now() + 120_000 }
    probes++
  }

  function observe(event: Event) {
    const key = hash(event.data.sessionID)
    if (event.type === "session.compaction.failed") {
      const row = state(key)
      delete row.armed
      delete row.failed
      const type = event.data.error?.type
      if (type && !["aborted", "compaction.interrupted", "compaction.unavailable"].includes(type)) {
        row.failed = Date.now()
        failures++
      }
      return
    }
    if (event.type === "session.step.started") {
      if (event.data.agent !== "compaction")
        state(key).step = { id: hash(event.data.assistantMessageID), output: false, stopped: false, echo: false }
      return
    }
    const row = sessions.get(key)
    if (!row) return
    if (event.type === "session.compaction.ended" || event.type === "session.execution.interrupted") {
      delete row.failed
      delete row.armed
    }
    const step = row.step
    if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed"
      || event.type === "session.execution.interrupted") {
      if (event.type === "session.execution.succeeded" && step?.stopped && step.echo) echoes++
      if (event.type === "session.execution.failed" && step?.stopped && !step.output
        && event.data.error?.type === "empty-response") exhausted++
      delete row.step
      delete row.probe
      return
    }
    if (!step || !("assistantMessageID" in event.data) || hash(event.data.assistantMessageID) !== step.id) return
    switch (event.type) {
      case "session.text.ended":
        if (event.data.text.trim()) step.output = true
        if (row.probe && Date.now() <= row.probe.expires && event.data.text.trim() === row.probe.code) step.echo = true
        break
      case "session.tool.called":
      case "session.tool.success":
      case "session.tool.failed":
        step.output = true
        break
      case "session.step.ended":
        if (step.stopped) return
        step.stopped = event.data.finish === "stop"
        if (step.stopped && !step.output) empty++
        break
      case "session.step.failed":
        delete row.step
    }
  }

  function after(event: ToolHooks["execute.after"]) {
    if (event.agent !== "solo" && !isWorker(event.agent)) return
    const row = state(hash(event.sessionID))
    if (["write", "edit", "patch", "apply_patch"].includes(event.tool)) {
      delete row.checks
      return
    }
    if (event.status !== "completed" || event.tool !== "shell" || event.result.metadata?.status !== "completed") return
    const exit = event.result.metadata.exit
    const kind = validation(event.input)?.kind
    if (kind && typeof exit === "number" && Number.isSafeInteger(exit)) {
      row.checks ??= new Map()
      row.checks.set(kind, exit)
    }
  }

  function start(key: string, run: string) {
    const row = state(key)
    if (row.run !== run) {
      row.run = run
      delete row.checks
    }
  }

  function finish(key: string, status: string, run?: string) {
    const id = run ?? key
    if (evidence.has(id)) return
    const row = sessions.get(key)
    const checks = row?.run === run ? row?.checks : undefined
    const seen = checks?.size ? [...checks].map(([name, exit]) => `${name}=${exit}`).join(", ") : "미관측"
    evidence.set(id, `${id.slice(0, 10)} · 보고 ${status} · 종료 코드 ${seen}`)
    if (evidence.size > 8) evidence.delete(evidence.keys().next().value!)
    if (row && row.run === run) {
      delete row.run
      delete row.checks
    }
  }

  async function recover(sessionID: string, compact: () => Promise<unknown>) {
    const row = sessions.get(hash(sessionID))
    if (!row?.failed || Date.now() - row.failed > 600_000 || (row.armed && row.armed > Date.now()))
      throw new Error("최근 10분 내 이 세션에서 관측한 압축 실패가 없거나 복구 중입니다.")
    row.armed = Date.now() + 30_000
    try {
      await compact()
    } catch {
      delete row.armed
      throw new Error("로컬 압축 요청을 등록하지 못했습니다.")
    }
  }

  function compaction(event: SessionCompaction) {
    supply(event)
    // Use the system prompt: when shrinking a request, the host can drop trailing messages but keeps this.
    if (!event.result && conversational.has(event.agent))
      event.system = [...event.system, { type: "text", text: userWords }]
  }

  function supply(event: SessionCompaction) {
    const row = sessions.get(hash(event.sessionID))
    if (!row?.armed) return
    const expires = row.armed
    delete row.armed
    if (event.result || Date.now() > expires) return
    const summary = excerpts(event.messages)
    if (!summary) return
    event.result = { summary }
    delete row.failed
    supplied++
  }

  function report() {
    if (!(present || missing || probes || empty || failures || evidence.size)) return ""
    return "\n\n실행 진단 · 현재 플러그인 로드 이후\n" + [
      `공통 지침 표식 있음 ${present} · 없음 ${missing} · 전달 확인 ${echoes}/${probes}`,
      `빈 응답 단계 ${empty} · 호스트 재시도 소진 ${exhausted}`,
      `압축 실패 ${failures} · 로컬 요약 제공 ${supplied}`,
      ...[...evidence.values()].reverse(),
    ].join("\n")
  }

  return { context, observe, after, start, finish, recover, compaction, report }
}
