import { Plugin } from "@opencode/plugin/tui"
import { Stats } from "./rpc.js"

export default Plugin.define({
  id: `${Stats.id}-tui`,
  setup(ctx) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: `${Stats.id}.stats`,
        title: "vharness 실행 통계",
        slash: { name: "harness-stats" },
        async run() {
          const { directory, workspaceID } = ctx.location ?? ctx.data.location.default()
          const result = await ctx.client.rpc(Stats)
            .summary({ workspaceID }, { location: { directory } })
            .catch(() => undefined)
          const title = "vharness 실행 통계"
          const sections = typeof result === "string" ? result.split("\n\n") : ["통계를 불러오지 못했습니다."]
          if (sections.length === 1) return ctx.ui.dialog.alert({ title, message: sections[0]! })
          // Alerts do not scroll. Keep all groups accessible without extra RPCs.
          const pages = sections.flatMap(section => {
            const [heading, ...lines] = section.split("\n")
            const count = Math.max(1, Math.ceil(lines.length / 12))
            return Array.from({ length: count }, (_, i) => ({
              title: `${heading}${count > 1 ? ` (${i + 1}/${count})` : ""}`,
              message: lines.slice(i * 12, (i + 1) * 12).join("\n") || "기록 없음",
            }))
          })
          const page = await ctx.ui.dialog.select({ title, options: pages.map(value => ({ title: value.title, value })) })
          if (page) await ctx.ui.dialog.alert(page)
        },
      }],
    }))
  },
})
