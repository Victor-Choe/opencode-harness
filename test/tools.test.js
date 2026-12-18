import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { parse } from "jsonc-parser"
import { mergeServers, projects } from "../scripts/tools.mjs"

test("portable MCP setup preserves local JSONC, including existing server overrides", () => {
  const before = `{
    // My workspace
    "mcp": { "servers": { "astgrep": { "enabled": false }, "custom": { "type": "remote" }, } },
  }`
  const servers = { astgrep: { codemode: false }, codenav: { codemode: false } }
  const result = mergeServers(before, servers)
  assert.match(result, /\/\/ My workspace/)
  assert.deepEqual(parse(result).mcp.servers, {
    astgrep: { enabled: false }, custom: { type: "remote" }, codenav: servers.codenav,
  })
  assert.equal(mergeServers(result, servers), result)
  assert.deepEqual(JSON.parse(mergeServers("{}", servers)).mcp.servers, servers)
  for (const text of ["{", "null", '{"mcp":{"servers":[]}}'])
    assert.throws(() => mergeServers(text, servers), /refusing to overwrite/)
})

test("language tools follow sibling project manifests, not workspace or repo names", t => {
  const root = mkdtempSync(join(process.cwd(), ".fixtures-tools-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "lib"))
  writeFileSync(join(root, "lib/package.json"), "{}")
  assert.deepEqual(projects(root), { go: false, python: {}, linters: [] })
  const api = join(root, "my api")
  mkdirSync(join(api, ".venv/bin"), { recursive: true })
  writeFileSync(join(api, ".venv/bin/python"), "")
  writeFileSync(join(api, "pyproject.toml"), "[tool.ruff.lint]")
  writeFileSync(join(root, "go.work"), "")
  writeFileSync(join(root, "lib/package.json"), '{"devDependencies":{"eslint":"^9"}}')
  const result = projects(root)
  assert.equal(result.go, true)
  assert.equal(result.python[api].python.pythonPath, join(api, ".venv/bin/python"))
  assert.deepEqual(result.linters.sort(), [join(root, "lib/node_modules/.bin/eslint"), join(api, ".venv/bin/ruff")])
})
