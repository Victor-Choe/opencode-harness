import { Plugin } from "@opencode/plugin/tui"
import { Stats } from "./rpc.js"

export default Plugin.define({
  id: `${Stats.id}-tui`,
  setup(ctx) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: `${Stats.id}.stats`,
        title: "Harness 실행 통계",
        slash: { name: "harness-stats" },
        async run() {
          const { directory, workspaceID } = ctx.location ?? ctx.data.location.default()
          const result = await ctx.client.rpc(Stats)
            .summary({ workspaceID }, { location: { directory } })
            .catch(() => undefined)
          await ctx.ui.dialog.alert({
            title: "Harness 실행 통계",
            message: typeof result === "string" ? result : "통계를 불러오지 못했습니다.",
          })
        },
      }],
    }))
  },
})
