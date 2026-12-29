import { Plugin } from "@opencode/plugin"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import { fileURLToPath } from "node:url"
import { checkpointTool } from "./checkpoint.js"
import { history } from "./database.js"
import { workingContext } from "./evidence.js"
import { gitTools } from "./git-tools.js"
import { checkNavigation, failureGuard } from "./guard.js"
import { intelligence } from "./intelligence.js"
import { incrementalContext } from "./progress.js"
import { toolResultPruner } from "./prune.js"
import { outputSpill } from "./spill.js"
import { collector, contextWindow, hash, measure, types } from "./metrics.js"
import { report } from "./report.js"
import { Stats } from "./rpc.js"
import { outcomeInput, parseOutcome } from "./outcomes.js"
import { currentProfile } from "./profile.js"
import { runtime } from "./runtime.js"
import { checkDelegation } from "./sessions.js"
import { parseSolo, soloInput } from "./tracking.js"
import { trace } from "./trace.js"
import { worktreeTool } from "./worktree.js"

const workspace = fileURLToPath(new URL("../../", import.meta.url))

export default Plugin.define({
  id: Stats.id,
  async setup(ctx) {
    const { project, directory, workspaceID } = ctx.location
    let degraded = false
    const records = history(hash(project.id, project.canonical, directory, workspaceID), () => { degraded = true })
    const controller = new AbortController()
    const collect = collector()
    const context = contextWindow()
    const progress = incrementalContext(workspace, directory)
    const spill = outputSpill(fileURLToPath(new URL("../data/spill/", import.meta.url)))
    const pruner = toolResultPruner()
    await spill.cleanup().catch(() => { degraded = true })
    const work = workingContext(ctx, workspace, controller.signal, { workspace, directory, lookup: records.available })
    let stopped = false

    const guard = failureGuard()
    const live = runtime()
    const mode = process.env.OPENCODE_HARNESS_INTELLIGENCE
    const enabled = mode === "1" || mode === "context"
    const traces = mode === "context" ? trace(workspace, directory) : undefined
    let analyst: ReturnType<typeof intelligence> | undefined
    await ctx.tool.hook("execute.before", event => {
      checkNavigation(workspace, event)
      progress.before(event)
      guard.before(event)
      if (event.tool === "subagent") return checkDelegation(ctx, controller.signal, event)
      return work.before(event).catch(() => { degraded = true })
    })
    await ctx.tool.hook("execute.after", event => {
      const length = progress.text(event)?.length
      try { traces?.after(event) } catch { degraded = true }
      guard.after(event)
      try { live.after(event) } catch { degraded = true }
      return work.after(event).then(() => progress.after(event, length)).catch(() => { degraded = true })
    })
    await ctx.session?.hook?.("prompt", event => {
      guard.prompt(event)
      progress.reset(event.sessionID)
      work.prompt(event.sessionID, event.prompt?.text)
      try { traces?.prompt(event.sessionID, event.prompt?.text) } catch { degraded = true }
    })
    await ctx.session?.hook?.("context", async event => {
      try { live.context(event) } catch { degraded = true }
      try { progress.context(event) } catch { degraded = true }
      try { await spill.apply(event) } catch { degraded = true }
    })
    async function cleanHistory(event: SessionRequest) {
      try { progress.clean(event) } catch { degraded = true }
      try { await spill.apply(event) } catch { degraded = true }
    }
    await ctx.session?.hook?.("compaction", async event => {
      progress.reset(event.sessionID)
      await cleanHistory(event)
      try { live.compaction(event) } catch { degraded = true }
      if (!event.result) try { pruner.apply(event) } catch { degraded = true }
    })
    await ctx.session?.hook?.("generate", cleanHistory)
    await ctx.session?.hook?.("title", cleanHistory)
    await ctx.command?.transform(editor => editor.add({
      name: "harness-recover",
      description: "압축 실패 후 로컬 발췌로 재압축합니다. 이전 맥락 일부가 생략됩니다.",
      execute: ({ sessionID }) => live.recover(sessionID, () => ctx.session.compact({ sessionID })),
    }))
    const readonly = gitTools(workspace, request => ctx.permission.assert(request), directory, project.directory, controller.signal)
    await ctx.tool.transform(editor => {
      editor.add(checkpointTool(workspace, ctx.permission.assert))
      editor.add(worktreeTool(workspace, ctx.permission.assert))
      for (const tool of readonly) editor.add(tool)
    })

    await ctx.tool.transform(editor => editor.add({
      name: "harness_outcome",
      description: "Label the original worker sessionID. Lead or Solo: success/failed/blocked. Optional reason for failed/blocked only. Assigning parent: rework or escalated (new session only). Reviewer: pass/changes_required/inconclusive. Optional lesson for changes_required only. Omitted rounds are assigned. Never retry a skipped label.",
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
          const exits = enabled && mark.kind === "lead" ? live.exits(mark.task) : undefined
          const reason = records.record(mark, exits, exits && traces?.snapshot(mark.task))
          if (!reason && mark.kind === "reviewer") traces?.review(mark.actor, mark.task)
          if (!reason && mark.kind === "lead") {
            traces?.finish(mark.task)
            live.finish(mark.task, mark.status)
            analyst?.wake()
          }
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
          const exits = enabled && mark.action !== "start" ? live.exits(mark.session, mark.run) : undefined
          if (controller.signal.aborted || !records.solo(mark, exits, exits && traces?.snapshot(mark.session, mark.run)))
            return { content: "Skipped: missing or stale run." }
          if (mark.action === "start") {
            live.start(mark.session, mark.run)
            traces?.start(mark.session, mark.run)
          } else {
            traces?.finish(mark.session)
            live.finish(mark.session, mark.action, mark.run)
            analyst?.wake()
          }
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
        const warning = stopped ? "수집이 중단되었습니다.\n"
          : degraded ? "수집 중 일부 기록이 누락되었을 수 있습니다.\n" : ""
        try {
          return warning + report(records.read(), records.usage(), records.tasks(), records.tracking(), records.lessons())
            + live.report() + progress.report() + spill.report() + pruner.report() + (analyst?.report() ?? "")
        } catch {
          return warning + "저장된 통계를 읽지 못했습니다."
        }
      },
    })

    async function observe() {
      const events = ctx.event.subscribe({ types: [...types, "session.text.ended"] as const, signal: controller.signal })
      for await (const event of events) {
        if (controller.signal.aborted) break
        if (event.location?.directory !== directory || event.location.workspaceID !== workspaceID) continue
        try { live.observe(event) } catch { degraded = true }
        try { traces?.observe(event) } catch { degraded = true }
        if (event.type === "session.text.ended") continue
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
    if (enabled) analyst = intelligence(() => records.analysis(!!traces),
      (input, options) => ctx.experimental.generate.text(input, options), controller.signal)
    const task = observe().then(finished, finished)
    return async () => {
      controller.abort()
      await task
      records.close()
    }
  },
})
