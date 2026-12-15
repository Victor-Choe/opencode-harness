import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

export const build = process.env.HARNESS_TEST_BUILD || join(process.cwd(), "dist")

// Host.resolve must see an actual standalone package. Never load a server
// from the working checkout or copy an existing database into a test.
export function clone() {
  const temp = mkdtempSync(join(process.cwd(), ".fixtures-test-"))
  const root = join(temp, "opencode-harness")
  mkdirSync(root, { mode: 0o700 })
  for (const file of ["package.json", "scripts/migrate-h2.mjs", "scripts/install.mjs"])
    cpSync(file, join(root, file))
  for (const name of ["index", "metrics", "report", "rpc", "tui", "database", "usage", "outcomes"])
    cpSync(join(build, name + ".js"), join(root, "dist", name + ".js"))
  return { temp, root, cleanup: () => rmSync(temp, { recursive: true, force: true }) }
}
