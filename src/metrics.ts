import { createHash } from "node:crypto"
import type { OpenCodeEvent } from "@opencode/client"

export const types = [
  "session.created", "session.agent.selected",
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.step.started", "session.step.first-token", "session.step.ended", "session.step.failed",
  "session.retry.scheduled",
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
  "read", "write", "edit", "patch", "apply_patch", "shell", "bash", "glob", "grep",
  "subagent", "question", "webfetch", "websearch", "harness_outcome", "harness_checkpoint", "harness_worktree",
  "harness_repos", "harness_status", "harness_diff", "harness_changes",
  "openai", "anthropic", "google", "opencode", "github-copilot", "claude-agent", "opencode-go",
  "gpt-5", "gpt-6.3-astra", "opus", "sonnet", "muse-ember-1.1-free", "deepseek-v4.1-flash",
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
  | { kind: "owner"; session: string; label: string; variant: string }
  | { kind: "non-worker"; session: string }
  | { kind: "promotion"; session: string; to: NonNullable<ReturnType<typeof promotion>> }
  | { kind: "usage"; session: string; label: string; variant: string; cost: number | null;
      tokens: [number, number, number, number, number] | null }

export function isWorker(agent: string) {
  return ["worker-lite", "worker", "worker-hard"].includes(agent)
}

// Project only numeric accounting fields and fixed identifiers. Never infer a
// handoff from sibling order, titles, prompts or the subagent tool payload.
export function measure(event: Event, sample?: Sample): Observation | undefined {
  switch (event.type) {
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
