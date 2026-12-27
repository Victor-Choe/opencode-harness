import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentInfo, SessionStepStarted } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"

const roles = ["lead", "solo", "orchestrator", "scout", "qa", "reviewer", "worker-lite", "worker", "worker-hard"]

// Snapshot the loaded distribution, not the checkout or a later rebuild.
export const buildID = (() => {
  try {
    const digest = createHash("sha256")
    const files = readdirSync(import.meta.dirname).filter(f => f.endsWith(".js") && f !== "tui.js").sort()
    if (!files.includes("profile.js")) return "unavailable"
    for (const file of files) {
      const bytes = readFileSync(join(import.meta.dirname, file))
      digest.update(JSON.stringify([file, bytes.length])).update(bytes)
    }
    return "b1-" + digest.digest("hex").slice(0, 12)
  } catch { return "unavailable" }
})()

function variant(value?: string) {
  // The host compares omission as "default"; p1 has always encoded omission as null.
  return value === "default" ? null : value ?? null
}

function resolved(text: unknown): text is string {
  return typeof text === "string" && !/\{(?:file|env):[^}]+\}/.test(text)
}

// p1 uses fixed field and role order. Permission order is significant (last
// match wins). Never enumerate the agent or its request, which may hold secrets.
export function fingerprint(agents: AgentInfo[]) {
  const rows = []
  for (const id of roles) {
    const matches = agents.filter(agent => agent.id === id)
    if ((id === "qa" || id === "solo") && matches.length === 0) continue
    if (matches.length !== 1) return
    const { model, system, instructions, steps, permissions } = matches[0]!
    if (!model || typeof model.providerID !== "string" || !model.providerID
      || typeof model.id !== "string" || !model.id
      || (model.variant !== undefined && typeof model.variant !== "string")
      || !resolved(system) || !system.trim()
      || (steps !== undefined && (!Number.isSafeInteger(steps) || steps < 1))
      || !Array.isArray(permissions)) return
    let extra: string | string[] | null = null
    if (resolved(instructions)) extra = instructions
    else if (instructions !== undefined) {
      if (!instructions || typeof instructions !== "object" || Array.isArray(instructions)
        || Object.keys(instructions).length !== 2
        || !Object.hasOwn(instructions, "selected") || !resolved(instructions.selected)
        || !Object.hasOwn(instructions, "unselected") || !resolved(instructions.unselected)) return
      extra = [instructions.selected, instructions.unselected]
    }
    const rules = []
    for (const { action, resource, effect } of permissions) {
      if (typeof action !== "string" || typeof resource !== "string" || !["allow", "ask", "deny"].includes(effect)) return
      rules.push([action, resource, effect])
    }
    rows.push([id, model.providerID, model.id, variant(model.variant), system, extra, steps ?? null, rules])
  }
  return "p1-" + createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 12)
}

export async function currentProfile(ctx: Plugin.Context, stop: AbortSignal,
  { agent, model }: Pick<SessionStepStarted["data"], "agent" | "model">) {
  if (stop.aborted) return
  const signal = AbortSignal.any([stop, AbortSignal.timeout(1000)])
  try {
    // The local registry includes resolved system text and merged permissions.
    // Read it anew for each new owner: config can reload without plugin setup.
    if (!ctx.agent) return "unavailable"
    const result = await Promise.race([
      ctx.agent.list(undefined, { signal }),
      new Promise<undefined>(resolve => { signal.onabort = () => resolve(undefined) }),
    ])
    if (stop.aborted) return
    if (signal.aborted) return "timeout"
    if (!result || result.location.directory !== ctx.location.directory) return "unavailable"
    // A queued step may predate a reload. Only the model is also on the
    // event, so reject a mismatch rather than attaching the new registry.
    const configured = result.data.find(item => item.id === agent)?.model
    if (!configured) return "incomplete"
    if (configured.providerID !== model.providerID || configured.id !== model.id
      || variant(configured.variant) !== variant(model.variant)) return "mismatch"
    return fingerprint(result.data) ?? "incomplete"
  } catch {
    // No fallback to a previous configuration, and no raw SDK diagnostics.
    if (!stop.aborted) return signal.aborted ? "timeout" : "unavailable"
  }
}
