import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { TestProject } from "vitest/node"

// Keep package resolution local, but never replace a watched plugin.
export function compile() {
  const output = mkdtempSync(join(process.cwd(), ".fixtures-compiled-"))
  function cleanup() {
    process.off("exit", cleanup)
    rmSync(output, { recursive: true, force: true })
  }
  process.once("exit", cleanup)
  try {
    execFileSync("node", ["node_modules/typescript/bin/tsc", "--outDir", output], { stdio: "inherit" })
    return { output, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

export default function setup(project: TestProject) {
  const { output, cleanup } = compile()
  project.config.env = { ...project.config.env, HARNESS_TEST_BUILD: output }
  return cleanup
}
