import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs, {
  cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Host } from "@opencode/plugin/host"
import { localSource } from "@opencode/plugin/source"
import { install, managed, preflight } from "../scripts/install.mjs"
import { build, clone } from "./fixture.mjs"

const { collector } = await import(pathToFileURL(join(build, "metrics.js")))
const read = path => readFileSync(path, "utf8")
const noop = () => {}
const config = "opencode.jsonc"
const source = file => join("config", file === config ? "workspace.jsonc" : file)
const files = [...managed, config]
const qa = ".agent/roles/qa.md"

function workspace(t) {
  const { root, temp: parent, cleanup } = clone()
  t.after(cleanup)
  for (const file of files) cpSync(source(file), join(root, source(file)))
  return { root, parent }
}

function write(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}

function links(parent) {
  for (const file of files) {
    const path = join(parent, file)
    assert.ok(!isAbsolute(readlinkSync(path)))
    assert.equal(realpathSync(path), join(parent, "opencode-harness", source(file)))
  }
}

// Mirror V2.5.1's direct config discovery within the fixture boundary. The
// document path (not its realpath) is passed to both resolution operations.
function resolveConfig(start, parent) {
  const documents = []
  for (let dir = start; ; dir = dirname(dir)) {
    for (const name of ["opencode.json", config]) {
      const file = join(dir, name)
      if (existsSync(file)) documents.push(file)
    }
    if (dir === parent) break
    assert.notEqual(dir, dirname(dir))
  }
  assert.deepEqual(documents, [join(parent, config)])
  const base = dirname(documents[0])
  const info = JSON.parse(read(documents[0]).replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"))
  assert.deepEqual(info.plugins, ["./opencode-harness"])
  const directory = fileURLToPath(localSource(info.plugins[0], base))
  assert.equal(directory, join(parent, "opencode-harness"))
  const paths = Host.resolve({ directory })
  for (const [key, name] of [["server", "index"], ["tui", "tui"], ["rpc", "rpc"]])
    assert.equal(fileURLToPath(paths[key]), join(directory, "dist", name + ".js"))
  const used = new Set()
  for (const agent of Object.values(info.agents)) {
    for (const [, file] of (agent.system ?? "").matchAll(/\{file:([^}]+)\}/g)) {
      assert.ok(managed.includes(file))
      assert.equal(read(resolve(base, file)), read(join(directory, source(file))))
      used.add(file)
    }
  }
  assert.deepEqual(used, new Set(managed))
  return info
}

test("effective workspace permissions protect env reads and bound worker-lite operations", t => {
  const { root, parent } = workspace(t)
  install(root, noop)
  const { permissions, agents } = resolveConfig(root, parent)
  // V2 matches whole resources, including slashes; the last matching rule wins.
  function matches(pattern, value) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")
    return new RegExp(`^${escaped}$`).test(value) || (pattern.endsWith(" *") && value === pattern.slice(0, -2))
  }
  function effect(id, action, resource) {
    const rules = [...permissions, ...agents[id]?.permissions ?? []]
    return rules.findLast(rule => matches(rule.action, action) && matches(rule.resource, resource))?.effect ?? "allow"
  }
  for (const id of ["build", "plan", ...Object.keys(agents)]) {
    assert.equal(effect(id, "harness_outcome", "*"),
      ["lead", "orchestrator", "qa", "reviewer"].includes(id) ? "allow" : "deny", id)
    for (const path of [".env", ".env.local", "app/.env.production", "app/.env.example.bak", "test.env"])
      assert.equal(effect(id, "read", path), "deny", `${id}: ${path}`)
    for (const path of [".env.example", "app/.env.example", "app/main.ts"])
      assert.equal(effect(id, "read", path), "allow", `${id}: ${path}`)
  }
  const lite = (action, value) => effect("worker-lite", action, value)
  for (const file of ["VERSION", "pkg/version.txt"]) assert.equal(lite("edit", file), "allow")
  for (const file of [".env", "src/main.ts", "package.json", "app/package.json", "preVERSION", "version.txt.bak"])
    assert.equal(lite("edit", file), "deny")
  for (const cmd of ["git status --short", "git log -20 --oneline", "npm test", "npm run build", ".venv/bin/pytest -q"])
    assert.equal(lite("shell", cmd), "allow")
  const documented = Array.from(read(join(parent, ".agent/roles/worker-lite.md")).matchAll(/`([^`]+)`/g), m => m[1])
  assert.deepEqual(agents["worker-lite"].permissions.filter(p => p.action === "shell" && p.effect === "allow")
    .map(p => p.resource).sort(), documented.sort())
  for (const cmd of ["git push", "git reset --hard", "npm install", "npm test -- --update", "node script.js", "rm x", "sudo x"])
    assert.equal(lite("shell", cmd), "deny")
  for (const action of ["grep", "subagent", "external_directory", "webfetch", "any_mcp_tool"])
    assert.equal(lite(action, "worker"), "deny")
  assert.equal(effect("worker", "edit", "src/main.ts"), "allow")
  assert.equal(effect("worker", "shell", "git push origin main"), "ask")
  assert.equal(effect("lead", "edit", "src/main.ts"), "deny")
})

test("dry run is read-only; linked workspace survives relocation, including clone and config descendants", t => {
  const { root, parent } = workspace(t)
  assert.ok(!existsSync(config) && !existsSync(join("config", config)))
  const check = execFileSync(process.execPath, ["scripts/install.mjs", "--check"], { cwd: root, encoding: "utf8" })
  assert.match(check, /opencode.jsonc: create -> opencode-harness\/config\/workspace.jsonc/)
  assert.deepEqual(readdirSync(parent), ["opencode-harness"])
  write(join(root, "config/.agent/unlisted.md"), "not managed")
  const backup = install(root, noop)
  assert.ok(!existsSync(join(parent, ".agent/unlisted.md")))
  assert.equal(JSON.parse(read(join(backup, "changes.json"))).length, 16)
  links(parent)
  write(join(root, source(qa)), "updated after pull")
  assert.equal(read(join(parent, qa)), "updated after pull")
  const path = join(root, source(config))
  write(path, read(path).replace('"steps": 40', '"steps": 41'))
  const moved = parent + "-moved"
  renameSync(parent, moved)
  t.after(() => rmSync(moved, { recursive: true, force: true }))
  links(moved)
  for (const name of [".", "sibling", "sibling/packages/deep", "opencode-harness", "opencode-harness/config/.agent"]) {
    const start = join(moved, name)
    mkdirSync(start, { recursive: true })
    const { agents, default_agent, experimental, policies } = resolveConfig(start, moved)
    assert.equal(default_agent, "lead")
    assert.equal(agents.lead.steps, 41)
    assert.equal(experimental.subagent_depth, 2)
    assert.ok(policies.some(p => p.resource === "shell:sudo *" && p.effect === "deny"))
    assert.ok(agents.lead.permissions.some(p => p.action === "subagent" && p.resource === "orchestrator"))
    const collect = collector()
    for (const [agent, value] of Object.entries(agents)) {
      const [providerID, id] = value.model.split("#")[0].split("/")
      const data = { sessionID: "fixture", assistantMessageID: agent, agent, model: { providerID, id }, started: 0 }
      collect({ type: "session.step.started", data })
      assert.equal(collect({ type: "session.step.ended", data, created: 1 }).label, `${agent} ${providerID}/${id}`)
    }
  }
})

test("H2 migration backs up all 16 original files including local QA; rerun preserves links and unrelated data", t => {
  const { root, parent } = workspace(t)
  // Same H2 layout and configuration, synthetic local-only comment and QA.
  for (const name of files) cpSync(join(root, source(name)), join(parent, name))
  const original = read(join(parent, config)).replace('"$schema"', '// local\n  "$schema"')
  write(join(parent, config), original)
  write(join(parent, qa), "local QA")
  for (const file of [".agent/plans/keep.md", ".agent/roles/other.md", ".opencode-harness-old/config.before"])
    write(join(parent, file), "untouched")
  symlinkSync("missing", join(parent, ".agent/unrelated"))
  const backup = install(root, noop)
  assert.equal(dirname(backup), parent)
  assert.equal(lstatSync(backup).mode & 0o777, 0o700)
  for (const file of files) {
    const expected = file === qa ? "local QA" : file === config ? original : read(source(file))
    assert.equal(read(join(backup, file + ".before")), expected)
  }
  links(parent)
  assert.equal(read(join(parent, qa)), read(source(qa)))
  assert.equal((read(join(parent, config)).match(/\.\/opencode-harness/g) ?? []).length, 1)
  const names = readdirSync(parent)
  const plan = preflight(root)
  assert.ok(plan.entries.every(item => item.action === "unchanged"))
  assert.equal(install(root, noop), undefined)
  assert.deepEqual(preflight(root), plan)
  assert.deepEqual(readdirSync(parent), names)
  assert.equal(readlinkSync(join(parent, ".agent/unrelated")), "missing")
  for (const file of [".agent/plans/keep.md", ".agent/roles/other.md", ".opencode-harness-old/config.before"])
    assert.equal(read(join(parent, file)), "untouched")
})

test("divergent contents and stale leaf links are replaced without following their targets", t => {
  const { parent, root } = workspace(t)
  const outside = join(parent, "private")
  write(outside, "unmodified")
  write(join(parent, qa), "completely different")
  symlinkSync(outside, join(parent, config))
  symlinkSync("broken", join(parent, ".agent/style.md"))
  const backup = install(root, noop)
  links(parent)
  assert.equal(read(outside), "unmodified")
  assert.equal(readlinkSync(join(backup, config + ".before")), outside)
  assert.equal(readlinkSync(join(backup, ".agent/style.md.before")), "broken")
  assert.equal(read(join(backup, qa + ".before")), "completely different")
  rmSync(join(parent, config))
  write(join(parent, config), '{"plugins":["old"],"model":"other"}')
  const next = install(root, noop)
  assert.equal(read(join(next, config + ".before")), '{"plugins":["old"],"model":"other"}')
  assert.deepEqual(JSON.parse(read(join(next, "changes.json"))).map(item => item.file), [config])
  links(parent)
})

test("unsafe ancestors, linked sources, directory collisions and alternate configs stop before build", t => {
  for (const file of [".agent", ".agent/roles", "opencode.json", "opencode-harness/config",
    "opencode-harness/config/.agent", "opencode-harness/config/.agent/style.md",
    "opencode-harness/dist", "opencode-harness/node_modules", "opencode-harness/opencode.jsonc"]) {
    const { parent, root } = workspace(t)
    const path = join(parent, file)
    const outside = join(parent, "outside")
    mkdirSync(dirname(path), { recursive: true })
    if (existsSync(path)) renameSync(path, outside)
    else mkdirSync(outside)
    symlinkSync(outside, path)
    assert.throws(() => install(root, () => assert.fail("must not compile")), /Unsafe|Conflicting/)
    assert.ok(!existsSync(join(parent, config)))
    assert.equal(readlinkSync(path), outside)
  }
  for (const conflict of ["opencode.json", config, qa]) {
    const { parent, root } = workspace(t)
    const path = join(parent, conflict)
    if (conflict === "opencode.json") write(path, "other")
    else mkdirSync(path, { recursive: true })
    assert.throws(() => install(root, noop), /Unsafe|Conflicting/)
    assert.ok(!existsSync(join(parent, ".agent/style.md")))
  }
})

test("rejects hardlinks, renamed clones, unmanaged references and non-local plugin paths", t => {
  const { root, parent } = workspace(t)
  linkSync(join(root, "package.json"), join(parent, config))
  assert.throws(() => install(root, noop), /Unsafe file/)
  rmSync(join(parent, config))
  const file = join(root, source(config))
  const original = read(file)
  for (const invalid of [original.replace("{file:.agent/style.md}", "{file:unexpected.md}"),
    original.replace("./opencode-harness", "opencode-harness")]) {
    write(file, invalid)
    assert.throws(() => install(root, noop), /Unexpected workspace/)
  }
  const renamed = join(parent, "renamed")
  renameSync(root, renamed)
  assert.throws(() => install(renamed, noop), /Unsafe installation location/)
  assert.deepEqual(readdirSync(parent), ["renamed"])
})

test("setup refuses home, global config paths, Git checkouts and writable shared parents", t => {
  const { parent, root } = workspace(t)
  for (const key of ["HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_DIR"]) {
    assert.throws(() => execFileSync(process.execPath, ["scripts/install.mjs", "--apply"], {
      cwd: root, env: { ...process.env, [key]: parent }, stdio: "pipe",
    }), /Unsafe installation location/)
  }
  fs.chmodSync(parent, 0o777)
  assert.throws(() => install(root, noop), /Unsafe directory/)
  fs.chmodSync(parent, 0o700)
  t.mock.method(fs, "lstatSync", (path, options) =>
    path === join(parent, ".git") ? {} : lstatSync(path, options))
  assert.throws(() => install(root, noop), /Git checkout/)
  assert.ok(!existsSync(join(parent, config)))
})

test("build failure or a workspace edit during compilation cannot disturb the active plugin", t => {
  const { parent, root } = workspace(t)
  const path = join(root, "dist/index.js")
  const before = read(path)
  assert.throws(() => install(root, (_, stage) => {
    write(join(stage, "dist/index.js"), "partial")
    throw new Error("build failed")
  }), /build failed/)
  assert.deepEqual(readdirSync(parent), ["opencode-harness"])
  assert.throws(() => install(root, () => write(join(parent, config), "new")), /Workspace changed/)
  assert.equal(read(join(parent, config)), "new")
  assert.equal(read(path), before)
  assert.ok(!existsSync(join(parent, ".agent")))
})

test("late link failure restores old regular files, stale links and active build and removes new entries", t => {
  const { parent, root } = workspace(t)
  const path = join(parent, config)
  write(path, "old config")
  write(join(parent, ".agent/style.md"), "old style")
  symlinkSync("missing", join(parent, ".agent/protocol.md"))
  const output = join(root, "dist/index.js")
  const original = read(output)
  t.mock.method(fs, "symlinkSync", (target, dest) => {
    if (dest === path) throw new Error("injected failure")
    symlinkSync(target, dest)
  })
  assert.throws(() => install(root, (_, stage) => {
    write(join(stage, "dist/index.js"), "replacement")
    return ["dist/index.js"]
  }), /injected failure/)
  assert.equal(read(path), "old config")
  assert.equal(read(join(parent, ".agent/style.md")), "old style")
  assert.equal(readlinkSync(join(parent, ".agent/protocol.md")), "missing")
  assert.deepEqual(readdirSync(join(parent, ".agent")).sort(), ["protocol.md", "style.md"])
  assert.equal(read(output), original)
})
