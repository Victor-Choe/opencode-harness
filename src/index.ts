import { Plugin } from "@opencode/plugin"
import { history } from "./database.js"
import { collector, hash, types } from "./metrics.js"
import { report } from "./report.js"
import { Stats } from "./rpc.js"

export default Plugin.define({
  id: Stats.id,
  async setup(ctx) {
    const { project, directory, workspaceID } = ctx.location
    const records = history(hash(project.id, project.canonical, directory, workspaceID))
    const controller = new AbortController()
    const collect = collector()
    let degraded = false
    let stopped = false

    await ctx.rpc.register(Stats, {
      async summary(input) {
        if (controller.signal.aborted) return "수집이 중단되었습니다."
        // V2.5.1's public RPC location selector only carries a directory.
        const requested = input && typeof input === "object" && "workspaceID" in input ? input.workspaceID : undefined
        if (requested !== workspaceID) return "현재 워크스페이스의 통계를 확인할 수 없습니다."
        const warning = stopped ? "수집이 중단되었습니다.\n"
          : degraded ? "수집 중 일부 기록이 누락되었을 수 있습니다.\n" : ""
        try {
          return warning + report(records.read())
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
          if (sample) records.append(event.created, event.id, sample)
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
