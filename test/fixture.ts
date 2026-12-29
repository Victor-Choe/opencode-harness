import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"

function testBuild() {
  const path = process.env.HARNESS_TEST_BUILD
  if (
    !path ||
    dirname(path) !== process.cwd() ||
    !/^\.fixtures-compiled-\w+$/.test(basename(path)) ||
    realpathSync(path) !== path
  )
    throw new Error("Expected a temporary HARNESS_TEST_BUILD; run npm test")
  return path
}
export const build = testBuild()

type Hook = (event: object) => Promise<void>
type Tool = {
  name: string
  description: string
  options: { codemode: boolean; permission: string }
  input: { properties: Record<string, { enum?: string[]; description?: string }>; required?: string[] }
  execute(input: unknown, context: object): Promise<{ content: string }>
}

export function registry() {
  const tools = new Map<string, Tool>(),
    hooks = new Map<string, Hook>()
  return {
    tools,
    hooks,
    tool: {
      async transform(fn: (registry: { add(tool: Tool): void }) => void) {
        fn({
          add(tool) {
            tools.set(tool.name, tool)
          },
        })
      },
      async hook(name: string, fn: Hook) {
        hooks.set(name, fn)
      },
    },
    session: {
      async hook(name: string, fn: Hook) {
        hooks.set(name, fn)
      },
    },
  }
}

export function agents() {
  return ["lead", "orchestrator", "scout", "qa", "reviewer", "worker-lite", "worker", "worker-hard"].map(id => ({
    id,
    name: id,
    mode: id === "lead" ? "primary" : "subagent",
    hidden: false,
    model: id.startsWith("worker")
      ? { providerID: "openai", id: "gpt-5", variant: "medium" }
      : { providerID: "private-provider", id: "private-model", variant: "private-variant" },
    system: `private-prompt ${id}`,
    steps: 40,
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
  const root = join(temp, "vharness")
  mkdirSync(root, { mode: 0o700 })
  for (const file of ["package.json", "scripts/migrate-h2.ts", "scripts/install.ts"]) cpSync(file, join(root, file))
  for (const name of [
    "index",
    "progress",
    "spill",
    "prune",
    "evidence",
    "lessons",
    "intelligence",
    "trace",
    "metrics",
    "report",
    "rpc",
    "tui",
    "database",
    "usage",
    "outcomes",
    "profile",
    "tracking",
    "guard",
    "git",
    "checkpoint",
    "worktree",
    "sessions",
    "git-tools",
    "inspect",
    "patch",
    "runtime",
  ])
    cpSync(join(build, name + ".js"), join(root, "dist", name + ".js"))
  return { temp, root, cleanup: () => rmSync(temp, { recursive: true, force: true }) }
}
