import { createHash } from "node:crypto"
import type { OpenCodeEvent } from "@opencode/client"

export const types = [
  "session.created", "session.agent.selected",
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.step.started", "session.step.first-token", "session.step.ended", "session.step.failed",
  "session.retry.scheduled",
  "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
  "session.tool.input.started", "session.tool.called", "session.tool.success", "session.tool.failed",
] as const

type Event = Extract<OpenCodeEvent, { type: typeof types[number] }>
export type Sample = {
  kind: "execution" | "step" | "retry" | "tool"
  status: "ended" | "failed" | "interrupted" | "scheduled"
  label: string
  variant?: string
  ms: number | null
  first: number | null
}

export function hash(...parts: (string | undefined)[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

// Custom IDs can contain paths, credentials or arbitrary user-provided text.
const known = new Set([
  "build", "plan", "explore", "general", "compaction", "lead", "solo", "orchestrator", "scout",
  "qa", "reviewer", "worker-lite", "worker", "worker-hard",
  "read", "write", "edit", "patch", "apply_patch", "shell", "bash", "glob", "grep", "harness_solo",
  "subagent", "question", "webfetch", "websearch", "harness_outcome", "harness_checkpoint", "harness_worktree",
  "harness_repos", "harness_status", "harness_diff", "harness_changes",
  "openai", "anthropic", "google", "opencode", "github-copilot", "claude-agent", "opencode-go",
  "gpt-5", "gpt-6.3-astra", "opus", "sonnet", "muse-ember-1.1-free", "muse-ember-1.1", "deepseek-v4.1-flash",
])

function label(id: string) {
  return known.has(id) ? id : `#${hash(id).slice(0, 10)}`
}

const variants = new Set(["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"])

function identity({ agent, model }: Extract<Event, { type: "session.step.started" }>["data"]) {
  const variant = model.variant
  return {
    label: `${label(agent)} ${label(model.providerID)}/${label(model.id)}`,
    variant: !variant || variants.has(variant) ? variant ?? "" : `#${hash(variant).slice(0, 10)}`,
  }
}

export function validVariant(value: string) {
  return value === "" || variants.has(value) || /^#[a-f0-9]{10}$/.test(value)
}

export function validLabel(value: string) {
  return value === "" || value === "?" || (value.length <= 100
    && value.split(/[ /]/).every(part => known.has(part) || /^#[a-f0-9]{10}$/.test(part)))
}

type Start = { label: string; variant?: string; at?: number; first?: number }

function elapsed(start: number | undefined, end: number | undefined) {
  if (start === undefined || end === undefined || end < start) return null
  return end - start
}

export function collector() {
  const pending = new Map<string, Start>()
  function remember(key: string, start: Start) {
    pending.delete(key)
    pending.set(key, start)
    if (pending.size > 256) pending.delete(pending.keys().next().value!)
  }

  return (event: Event): Sample | undefined => {
    const { created } = event
    const empty = { label: "", ms: null, first: null } as const
    switch (event.type) {
      case "session.created":
      case "session.compaction.started":
      case "session.compaction.ended":
      case "session.compaction.failed":
      case "session.agent.selected": return
      case "session.execution.succeeded": return { kind: "execution", status: "ended", ...empty }
      case "session.execution.failed": return { kind: "execution", status: "failed", ...empty }
      case "session.execution.interrupted": return { kind: "execution", status: "interrupted", ...empty }
      case "session.retry.scheduled": return { kind: "retry", status: "scheduled", ...empty }
    }

    // Tool call IDs can be reused across messages and sessions.
    const { data } = event
    const tool = "id" in data
    const key = hash(data.sessionID, data.assistantMessageID, tool ? data.id : undefined)
    const start = pending.get(key)
    switch (event.type) {
      case "session.step.started": {
        remember(key, { ...identity(event.data), at: event.data.started })
        return
      }
      case "session.step.first-token":
        if (start) start.first ??= created
        return
      case "session.tool.input.started":
        remember(key, { label: label(event.data.name) })
        return
      case "session.tool.called":
        remember(key, { label: start?.label ?? "?", at: created })
        return
      case "session.step.ended":
      case "session.step.failed":
      case "session.tool.success":
      case "session.tool.failed": {
        pending.delete(key)
        const failed = event.type === "session.step.failed" || event.type === "session.tool.failed"
          || (event.type === "session.step.ended" && event.data.finish === "error")
        return {
          kind: tool ? "tool" : "step",
          status: failed ? "failed" : "ended",
          label: start?.label ?? "?",
          variant: start?.variant,
          ms: elapsed(start?.at, created),
          first: elapsed(start?.at, start?.first),
        }
      }
    }
  }
}

export function promotion(previous: string | undefined, agent: string) {
  if (previous === "worker-lite" && agent === "worker-hard") return "skip_escalation"
  if ((previous === "worker-lite" && agent === "worker") || (previous === "worker" && agent === "worker-hard"))
    return agent
}

export type Observation =
  | { kind: "session"; session: string; parent?: string }
  | { kind: "compaction"; session: string }
  | { kind: "owner"; session: string; label: string; variant: string }
  | { kind: "non-worker"; session: string }
  | { kind: "promotion"; session: string; to: NonNullable<ReturnType<typeof promotion>> }
  | { kind: "usage"; session: string; label: string; variant: string; cost: number | null;
      tokens: [number, number, number, number, number] | null
      pair?: { event: string; before: number; after: number } }

export function isWorker(agent: string) {
  return ["worker-lite", "worker", "worker-hard"].includes(agent)
}

// Project only numeric accounting fields and fixed identifiers. Never infer a
// handoff from sibling order, titles, prompts or the subagent tool payload.
export function measure(event: Event, sample?: Sample): Observation | undefined {
  switch (event.type) {
    case "session.compaction.ended": return { kind: "compaction", session: hash(event.data.sessionID) }
    case "session.step.started": {
      const { sessionID, agent } = event.data
      if (!agent || agent === "?") return
      if (isWorker(agent)) return { kind: "owner", session: hash(sessionID), ...identity(event.data) }
      return { kind: "non-worker", session: hash(sessionID) }
    }
    case "session.created": {
      const { sessionID, parentID } = event.data
      return { kind: "session", session: hash(sessionID), parent: parentID ? hash(parentID) : undefined }
    }
    case "session.agent.selected": {
      const { sessionID, previous, agent } = event.data
      const to = promotion(previous, agent)
      if (to) return { kind: "promotion", session: hash(sessionID), to }
      return
    }
    case "session.step.ended":
    case "session.step.failed": {
      const { sessionID, tokens, cost } = event.data
      const counts: [number, number, number, number, number] | undefined = tokens && [
        tokens.input, tokens.output, tokens.reasoning, tokens.cache?.read, tokens.cache?.write,
      ]
      return {
        kind: "usage", session: hash(sessionID), label: sample?.label ?? "?", variant: sample?.variant ?? "",
        cost: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null,
        tokens: counts?.every(n => Number.isSafeInteger(n) && n >= 0) ? counts : null,
      }
    }
  }
}

// Compaction has no shared operation ID. Never bridge a reload, an intervening
// failed/unknown step or two consecutive compactions. Ignore the summarizer.
export function contextWindow() {
  type Point = { at: number; label: string; variant: string; input: number }
  type State = Point & { phase: "last" | "started" | "ended" | "next"; id?: string; message?: string }
  const sessions = new Map<string, State>()
  function remember(key: string, state: State) {
    sessions.delete(key)
    sessions.set(key, state)
    if (sessions.size > 256) sessions.delete(sessions.keys().next().value!)
  }
  return (event: Event, sample?: Sample, row?: Observation) => {
    const { created, type } = event
    if (type !== "session.step.started" && type !== "session.step.ended" && type !== "session.step.failed"
      && type !== "session.compaction.started" && type !== "session.compaction.ended" && type !== "session.compaction.failed") return
    const key = hash(event.data.sessionID)
    const prev = sessions.get(key)
    if (type === "session.step.started" && event.data.agent === "compaction"
      || row?.kind === "usage" && row.label.startsWith("compaction ")) return
    sessions.delete(key)
    if (type === "session.compaction.started") {
      if (prev?.phase === "last" && prev.at <= created) remember(key, { ...prev, phase: "started", at: created })
    } else if (type === "session.compaction.ended") {
      if (prev?.phase === "started" && prev.at <= created)
        remember(key, { ...prev, phase: "ended", at: created, id: hash(event.id) })
    } else if (type === "session.step.started") {
      if (prev?.phase === "ended" && prev.at <= event.data.started)
        remember(key, { ...prev, phase: "next", message: hash(event.data.assistantMessageID) })
    } else if (type === "session.step.ended" && sample?.status === "ended" && sample.ms !== null
      && row?.kind === "usage" && row.tokens && row.label !== "?") {
      const input = row.tokens[0] + row.tokens[3] + row.tokens[4]
      if (!Number.isSafeInteger(input)) return
      if (prev?.phase === "next" && prev.id && prev.message === hash(event.data.assistantMessageID)
        && prev.label === row.label && prev.variant === row.variant && created - sample.ms >= prev.at)
        row.pair = { event: prev.id, before: prev.input, after: input }
      remember(key, { phase: "last", at: created, label: row.label, variant: row.variant, input })
    }
  }
}
