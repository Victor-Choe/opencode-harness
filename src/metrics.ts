import { createHash } from "node:crypto"
import type { OpenCodeEvent } from "@opencode/client"

export const types = [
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
  ms: number | null
  first: number | null
}

export function hash(...parts: (string | undefined)[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

// Custom IDs can contain paths, credentials or arbitrary user-provided text.
const known = new Set([
  "build", "plan", "explore", "general", "worker", "worker-hard", "orchestrator",
  "read", "write", "edit", "patch", "apply_patch", "shell", "bash", "glob", "grep",
  "subagent", "question", "webfetch", "websearch",
  "openai", "anthropic", "google", "opencode", "github-copilot",
])

function publicID(id: string) {
  return id.length <= 32 && (known.has(id)
    || /^gpt-\d+(?:\.\d+)?(?:-mini|-codex|-nano|-astra)?$/.test(id)
    || /^claude-(?:opus|sonnet|haiku)-\d+(?:[.-]\d+)?$/.test(id)
    || /^gemini-\d+(?:\.\d+)?-(?:flash|pro)$/.test(id))
}

function label(id: string) {
  return publicID(id) ? id : `#${hash(id).slice(0, 10)}`
}

export function validLabel(value: string) {
  return value === "" || value === "?" || (value.length <= 100
    && value.split(/[ /]/).every(part => publicID(part) || /^#[a-f0-9]{10}$/.test(part)))
}

type Start = { label: string; at?: number; first?: number }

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
        const { agent, model, started } = event.data
        remember(key, { label: `${label(agent)} ${label(model.providerID)}/${label(model.id)}`, at: started })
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
          ms: elapsed(start?.at, created),
          first: elapsed(start?.at, start?.first),
        }
      }
    }
  }
}
