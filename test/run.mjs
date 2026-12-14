import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

// A normal build would replace the plugin watched by an installed host.
const output = mkdtempSync(join(process.cwd(), ".fixtures-compiled-"))
try {
  for (const args of [
    ["node_modules/typescript/bin/tsc", "--outDir", output],
    ["--test", "test/*.test.js"],
  ]) {
    const result = spawnSync(process.execPath, args, {
      stdio: "inherit", env: { ...process.env, HARNESS_TEST_BUILD: output },
    })
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1
      break
    }
  }
} finally {
  rmSync(output, { recursive: true, force: true })
}
