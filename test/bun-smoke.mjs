// Run with Bun after building. No OpenCode service, credentials or real locations.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { Host } from "@opencode/plugin/host"
import { ensurePluginRuntime } from "@opencode/plugin/runtime"
import { createPluginSources } from "@opencode/plugin/source"
import { clone } from "./fixture.mjs"

assert.ok(process.versions.bun)
const { temp, root, cleanup: remove } = clone()
const cwd = process.cwd()
process.env.XDG_DATA_HOME = join(temp, "xdg")
const sources = createPluginSources(async () => {})
try {
  ensurePluginRuntime()
  const sibling = join(temp, "sibling/packages/deep")
  mkdirSync(sibling, { recursive: true })
  process.chdir(sibling)
  const paths = Host.resolve({ directory: root })
  const server = (await sources.read(paths.server)).module.default
  const tui = (await Host.load(paths.tui)).default
  const location = { directory: "/fixture", project: { id: "test", canonical: "/fixture" } }
  for (const write of [true, false]) {
    let summary, command, result, outcome
    const ready = Promise.withResolvers()
    const cleanup = await server.setup({
      location,
      tool: { async transform(fn) { fn({ add(tool) { outcome = tool } }) } },
      permission: { async assert({ action }) { assert.equal(action, "harness_outcome") } },
      rpc: { async register(_, handlers) { summary = handlers.summary } },
      event: { async *subscribe({ signal }) {
        if (write) {
          const data = { sessionID: "fixture", assistantMessageID: "msg" }
          yield { id: "session", type: "session.created", location, created: 0, data: { sessionID: "fixture" } }
          yield { id: "start", type: "session.step.started", location, created: 1,
            data: { ...data, started: 1, agent: "qa", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" } } }
          yield { id: "end", type: "session.step.failed", location, created: 31,
            data: { ...data, cost: 0.03, tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } } } }
          yield { id: "child", type: "session.created", location, created: 32,
            data: { sessionID: "ses_work", parentID: "fixture" } }
          yield { id: "assigned", type: "session.step.started", location, created: 33,
            data: { sessionID: "ses_work", assistantMessageID: "child-message", started: 33, agent: "worker",
              model: { providerID: "openai", id: "gpt-6.3-astra", variant: "medium" } } }
        }
        ready.resolve()
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
      } },
    })
    try {
      await ready.promise
      assert.equal(outcome.name, "harness_outcome")
      if (write) assert.equal((await outcome.execute({ task_id: "ses_work", status: "blocked" },
        { sessionID: "fixture", agent: "lead", id: "test", messageID: "msg" })).content, "Recorded.")
      assert.match(await summary({}), /라벨 수집률 100\.0% \(1\/1\) · 미판정 0 · 차단 1/)
      tui.setup({
        location,
        client: { rpc: () => ({ summary }) },
        keymap: { layer(factory) { command = factory().commands[0] } },
        ui: { dialog: {
          async select({ options }) { return options.find(item => item.title.startsWith("에이전트별")).value },
          async alert(options) { result = options.message },
        } },
      })
      assert.equal(command.slash.name, "harness-stats")
      await command.run()
      assert.match(result, /qa · \$0\.03 · 토큰 15 \(캐시 4\/5\)/)
      assert.match(await summary({}), /qa opencode-go\/deepseek-v4.1-flash · 1건\/실패 1 · 30ms/)
      for (const suffix of ["", "-wal", "-shm"])
        assert.equal(statSync(join(root, `data/harness.db${suffix}`)).mode & 0o777, 0o600)
      assert.ok(!existsSync(join(sibling, "data")) && !existsSync(process.env.XDG_DATA_HOME))
    } finally {
      await cleanup()
    }
  }
  console.log(`Bun ${Bun.version}: host loader, SQLite reopen and TUI RPC passed`)
} finally {
  sources.dispose()
  process.chdir(cwd)
  remove()
}
