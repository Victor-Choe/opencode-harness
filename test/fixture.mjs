import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

export const build = process.env.HARNESS_TEST_BUILD || join(process.cwd(), "dist")

export function registry() {
  const tools = new Map(), hooks = new Map()
  return {
    tools, hooks,
    tool: {
      async transform(fn) { fn({ add(tool) { tools.set(tool.name, tool) } }) },
      async hook(name, fn) { hooks.set(name, fn) },
    },
    session: { async hook(name, fn) {
      const previous = hooks.get(name)
      hooks.set(name, previous ? async event => { await previous(event); await fn(event) } : fn)
    } },
  }
}

export function agents() {
  return ["lead", "orchestrator", "scout", "qa", "reviewer", "worker-lite", "worker", "worker-hard"].map(id => ({
    id, name: id, mode: id === "lead" ? "primary" : "subagent", hidden: false,
    model: id.startsWith("worker") ? { providerID: "openai", id: "gpt-5", variant: "medium" }
      : { providerID: "private-provider", id: "private-model", variant: "private-variant" },
    system: `private-prompt ${id}`, steps: 40,
    permissions: [
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: "/private/path", effect: "deny" },
    ],
    request: { settings: { token: "private-key" }, headers: {}, body: {} },
  }))
}

// Host.resolve must see an actual standalone package. Never load a server
// from the working checkout or copy an existing database into a test.
export function clone() {
  const temp = mkdtempSync(join(process.cwd(), ".fixtures-test-"))
  const root = join(temp, "opencode-harness")
  mkdirSync(root, { mode: 0o700 })
  for (const file of ["package.json", "scripts/migrate-h2.mjs", "scripts/install.mjs"])
    cpSync(file, join(root, file))
  for (const name of ["index", "progress", "metrics", "report", "rpc", "tui", "database", "usage", "outcomes", "profile", "tracking",
    "guard", "git", "checkpoint", "worktree", "sessions", "git-tools", "inspect", "patch"])
    cpSync(join(build, name + ".js"), join(root, "dist", name + ".js"))
  return { temp, root, cleanup: () => rmSync(temp, { recursive: true, force: true }) }
}
