import { Plugin } from "@opencode/plugin"
import { fileURLToPath } from "node:url"
import { checkpointTool } from "./checkpoint.js"
import { history } from "./database.js"
import { gitTools } from "./git-tools.js"
import { checkNavigation, failureGuard } from "./guard.js"
import { incrementalContext } from "./progress.js"
import { collector, contextWindow, hash, measure, types } from "./metrics.js"
import { report } from "./report.js"
import { Stats } from "./rpc.js"
import { outcomeInput, parseOutcome } from "./outcomes.js"
import { currentProfile } from "./profile.js"
import { checkDelegation } from "./sessions.js"
import { parseSolo, soloInput } from "./tracking.js"
import { worktreeTool } from "./worktree.js"

const workspace = fileURLToPath(new URL("../../", import.meta.url))

export default Plugin.define({
  id: Stats.id,
  async setup(ctx) {
    const { project, directory, workspaceID } = ctx.location
    const records = history(hash(project.id, project.canonical, directory, workspaceID))
    const controller = new AbortController()
    const collect = collector()
    const context = contextWindow()
    const progress = incrementalContext()
    let degraded = false
    let stopped = false

    await ctx.session?.hook?.("context", event => {
      try { progress.context(event) } catch { degraded = true }
    })
    const guard = failureGuard()
    await ctx.tool.hook("execute.before", event => {
      checkNavigation(workspace, event)
      guard.before(event)
      if (event.tool === "subagent") return checkDelegation(ctx, controller.signal, event)
    })
    await ctx.tool.hook("execute.after", guard.after)
    await ctx.session?.hook?.("prompt", guard.prompt)
    const readonly = gitTools(workspace, request => ctx.permission.assert(request), directory, project.directory, controller.signal)
    await ctx.tool.transform(editor => {
      editor.add(checkpointTool(workspace, ctx.permission.assert))
      editor.add(worktreeTool(workspace, ctx.permission.assert))
      for (const tool of readonly) editor.add(tool)
    })

    await ctx.tool.transform(editor => editor.add({
      name: "harness_outcome",
      description: "Label the original worker sessionID. Lead or Solo: success/failed/blocked. Optional reason for failed/blocked only. Assigning parent: rework or escalated (new session only). Reviewer: pass/changes_required/inconclusive. Omitted rounds are assigned. Never retry a skipped label.",
      options: { codemode: false, permission: "harness_outcome" },
      input: outcomeInput,
      async execute(input, context) {
        const { agent, sessionID, id, messageID } = context
        const mark = parseOutcome(input, agent, sessionID, messageID)
        const skip = (reason: string) => ({ content: `Skipped: ${reason}.` })
        if (!mark) return skip("invalid input or role")
        if (controller.signal.aborted) return skip("unavailable")
        await ctx.permission.assert({
          sessionID, agent, action: "harness_outcome", resources: ["*"], save: [],
          source: { type: "tool", id, messageID },
        })
        try {
          if (controller.signal.aborted) return skip("unavailable")
          const reason = records.record(mark)
          return reason ? skip(reason) : { content: "Recorded." }
        } catch {
          degraded = true
          return skip("unavailable")
        }
      },
    }))

    await ctx.tool.transform(editor => editor.add({
      name: "harness_solo",
      description: "Solo direct implementation only. Start once, then finalize the returned run once with status and ordered direct review verdicts. Optional reason for failed/blocked only. Never retry a skipped record.",
      options: { codemode: false, permission: "harness_solo" },
      input: soloInput,
      async execute(input, { agent, sessionID, messageID, id }) {
        const mark = parseSolo(input, agent, sessionID, messageID)
        if (!mark || controller.signal.aborted) return { content: "Skipped: invalid or unavailable." }
        await ctx.permission.assert({
          sessionID, agent, action: "harness_solo", resources: ["*"], save: [],
          source: { type: "tool", id, messageID },
        })
        try {
          if (controller.signal.aborted || !records.solo(mark)) return { content: "Skipped: missing or stale run." }
          return { content: mark.action === "start" ? `Run: ${mark.run}` : "Recorded." }
        } catch {
          degraded = true
          return { content: "Skipped: unavailable." }
        }
      },
    }))

    await ctx.rpc.register(Stats, {
      async summary(input) {
        if (controller.signal.aborted) return "수집이 중단되었습니다."
        // V2.5.1's public RPC location selector only carries a directory.
        const requested = input && typeof input === "object" && "workspaceID" in input ? input.workspaceID : undefined
        if (requested !== workspaceID) return "현재 워크스페이스의 통계를 확인할 수 없습니다."
        const warning = (stopped ? "수집이 중단되었습니다.\n"
          : degraded ? "수집 중 일부 기록이 누락되었을 수 있습니다.\n" : "") + progress.report()
        try {
          return warning + report(records.read(), records.usage(), records.tasks(), records.tracking())
        } catch {
          return warning + "저장된 통계를 읽지 못했습니다."
        }
      },
    })

    async function observe() {
      const events = ctx.event.subscribe({ types, signal: controller.signal })
      for await (const event of events) {
        if (controller.signal.aborted) break
        if (event.location?.directory !== directory || event.location.workspaceID !== workspaceID) continue
        try {
          const sample = collect(event)
          const observation = measure(event, sample)
          context(event, sample, observation)
          if (!sample && !observation) continue
          const saveProfile = records.append(event.created, event.id, sample, observation)
          if (saveProfile && event.type === "session.step.started") {
            const id = await currentProfile(ctx, controller.signal, event.data)
            if (id) saveProfile(id)
          }
        } catch {
          degraded = true
        }
      }
    }
    const finished = () => { stopped = !controller.signal.aborted }
    const task = observe().then(finished, finished)
    return async () => {
      controller.abort()
      await task
      records.close()
    }
  },
})
