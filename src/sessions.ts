import type { Plugin } from "@opencode/plugin"
import { Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import { isWorker } from "./metrics.js"
import { validID } from "./outcomes.js"

function group(agent?: string) {
  if (agent && isWorker(agent)) return "worker"
  if (agent === "qa" || agent === "reviewer") return agent
}

export async function checkDelegation(ctx: Plugin.Context, stop: AbortSignal, event: ToolHooks["execute.before"]) {
  try {
    if (stop.aborted || (event.agent !== "lead" && event.agent !== "orchestrator")) return
    const { agent, sessionID } = event.input as Record<string, unknown>
    if (!validID(sessionID) || typeof agent !== "string") return
    const requested = group(agent)
    if (!requested) return
    // Refuse only on current host evidence. Bound even a host that ignores cancellation.
    const signal = AbortSignal.any([stop, AbortSignal.timeout(500)])
    const current = await Promise.race([
      ctx.session.get({ sessionID }, { signal }),
      new Promise<undefined>(resolve => { signal.onabort = () => resolve(undefined) }),
    ])
    if (signal.aborted || current?.id !== sessionID || current.parentID !== event.sessionID) return
    const actual = group(current.agent)
    if (!actual || actual === requested) return
  } catch {
    return
  }
  throw new ToolError({ message: "Keep worker, reviewer and QA sessions separate. Start a new session." })
}
