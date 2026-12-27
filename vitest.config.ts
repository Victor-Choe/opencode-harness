import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["test/*.test.ts"],
    globalSetup: "./test/run.ts",
    pool: "forks",
    isolate: true,
    cache: false,
    fsModuleCache: false,
    restoreMocks: true,
    testTimeout: 30_000,
    experimental: { viteModuleRunner: false, nodeLoader: false },
  },
})
