import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, vi } from "vitest"
import { parse } from "jsonc-parser"
import { mergeServers, projects, checkTools, serverDefaults } from "../scripts/tools.ts"

test("wholesale MCP replacement preserves local JSONC, unrelated servers and comments", () => {
  const before = `{
    // My workspace
    "mcp": { "servers": { "astgrep": { /* keep this */ "enabled": false }, "custom": { "type": "remote" }, } },
  }`
  const servers = { astgrep: { codemode: false }, codenav: { codemode: false } }
  const result = mergeServers(before, servers)
  assert.match(result, /\/\/ My workspace/)
  assert.match(result, /keep this/)
  assert.deepEqual(parse(result).mcp.servers, {
    astgrep: servers.astgrep,
    custom: { type: "remote" },
    codenav: servers.codenav,
  })
  assert.equal(mergeServers(result, servers), result)
  assert.deepEqual(JSON.parse(mergeServers("{}", servers)).mcp.servers, servers)
  for (const text of ["{", "null", '{"mcp":{"servers":[]}}'])
    assert.throws(() => mergeServers(text, servers), /refusing to overwrite/)
})

test("language tools follow sibling project manifests, not workspace or repo names", t => {
  const root = mkdtempSync(join(process.cwd(), ".fixtures-tools-"))
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "lib"))
  writeFileSync(join(root, "lib/package.json"), "{}")
  assert.deepEqual(projects(root), { go: false, python: {}, linters: [], missingRuff: [] })
  const api = join(root, "my api")
  mkdirSync(join(api, ".venv/bin"), { recursive: true })
  symlinkSync(process.execPath, join(api, ".venv/bin/python"))
  symlinkSync(process.execPath, join(api, ".venv/bin/ruff"))
  writeFileSync(join(api, "pyproject.toml"), "[tool.ruff.lint]")
  writeFileSync(join(root, "go.work"), "")
  writeFileSync(join(root, "lib/package.json"), '{"devDependencies":{"eslint":"^9"}}')
  const result = projects(root)
  assert.equal(result.go, true)
  assert.equal(result.python[api]?.python.pythonPath, join(api, ".venv/bin/python"))
  assert.deepEqual(result.linters.sort(), [join(root, "lib/node_modules/.bin/eslint"), join(api, ".venv/bin/ruff")])
})

test("Python and Ruff independently prefer .venv, then Pixi dev and default", t => {
  const root = mkdtempSync(join(process.cwd(), ".fixtures-tools-"))
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const dev = join(root, ".pixi/envs/dev/bin")
  const fallback = join(root, ".pixi/envs/default/bin")
  const venv = join(root, ".venv/bin")
  writeFileSync(join(root, "pixi.toml"), '[dependencies]\nruff = "*"')
  for (const bin of [dev, fallback, venv]) mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(fallback, "python"))
  symlinkSync(process.execPath, join(fallback, "ruff"))
  mkdirSync(join(dev, "python")) // Searchable directory, not an interpreter
  writeFileSync(join(dev, "ruff"), "") // Not executable
  const check = (pythonBin: string, ruffBin: string) => {
    const result = projects(root)
    assert.equal(result.python[root]?.python.pythonPath, join(pythonBin, "python"))
    assert.deepEqual(result.linters, [join(ruffBin, "ruff")])
    assert.deepEqual(result.missingRuff, [])
  }
  check(fallback, fallback)
  rmSync(join(dev, "python"), { recursive: true })
  symlinkSync(process.execPath, join(dev, "python"))
  check(dev, fallback)
  rmSync(join(dev, "ruff"))
  symlinkSync(process.execPath, join(dev, "ruff"))
  check(dev, dev)
  symlinkSync(process.execPath, join(venv, "python"))
  check(venv, dev)
  symlinkSync(process.execPath, join(venv, "ruff"))
  check(venv, venv)
})

test("missing declared Ruff only warns, but missing ESLint still fails check", t => {
  const root = mkdtempSync(join(process.cwd(), ".fixtures-tools-"))
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".opencode"))
  for (const cmd of ["git", "pyright-langserver", "typescript-language-server"])
    symlinkSync(process.execPath, join(root, cmd))
  const local = join(root, ".opencode/opencode.jsonc")
  const servers = {
    codenav: { codemode: false, command: ["node", process.execPath], environment: { PATH: root } },
    astgrep: { codemode: false, command: [process.execPath], environment: { AST_GREP_PATH: process.execPath } },
  }
  writeFileSync(local, JSON.stringify({ mcp: { servers } }))
  writeFileSync(join(root, "pyproject.toml"), "[tool.ruff]")
  mkdirSync(join(root, "api"))
  writeFileSync(join(root, "api/pixi.toml"), '[dependencies]\nruff = "*"')
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "log").mockImplementation(() => {})
  assert.equal(checkTools(root), true)
  assert.equal(warnings.mock.calls.length, 2)
  assert.match(warnings.mock.calls[0]?.[0], /Ruff/)
  for (const name of ["codenav", "astgrep"] as const) {
    const disabled = { ...servers, [name]: { ...servers[name], disabled: true } }
    writeFileSync(local, JSON.stringify({ mcp: { servers: disabled } }))
    assert.equal(checkTools(root), false)
  }
  writeFileSync(local, JSON.stringify({ mcp: { servers } }))
  writeFileSync(join(root, "package.json"), '{"devDependencies":{"eslint":"^9"}}')
  assert.equal(checkTools(root), false)
})

test("old shared and customized servers are replaced by checkout-local programs", () => {
  const base = join(process.cwd(), ".tools")
  const local = serverDefaults(base),
    previous = serverDefaults("/old/shared")
  for (const old of [previous, { ...previous, codenav: { command: ["custom"] }, astgrep: { disabled: true } }]) {
    const initial = JSON.stringify({ other: 42, mcp: { servers: { ...old, untouched: { type: "remote" } } } })
    const updated = mergeServers(initial, local)
    assert.deepEqual(parse(updated), { other: 42, mcp: { servers: { ...local, untouched: { type: "remote" } } } })
    assert.equal(mergeServers(updated, local), updated)
    assert.ok(!updated.includes("/old/"))
  }
  assert.throws(() => mergeServers('{"mcp":{},"mcp":{}}', local), /Ambiguous/)
})
