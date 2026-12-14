import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { install, managed, preflight } from "../scripts/install.mjs"
import { collector } from "../dist/metrics.js"

function workspace(t) {
  const parent = mkdtempSync(join(process.cwd(), ".fixtures-install-"))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, "renamed harness")
  mkdirSync(root)
  // Only copy allowlisted sources, never arbitrary files from the checkout.
  for (const name of ["opencode.jsonc.in", ...managed])
    cpSync(join("bundle", name), join(root, "bundle", name))
  cpSync("scripts/install.mjs", join(root, "scripts/install.mjs"))
  return { root, parent, config: join(parent, "opencode.jsonc") }
}

const read = path => readFileSync(path, "utf8")
const noop = () => {}

// This fixture accepts just the bundled JSONC layout: whole-line comments and trailing commas.
function parse(path) {
  return JSON.parse(read(path).replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"))
}

test("fresh parent, renamed clone, sibling and deep descendants resolve every reference from the config", t => {
  const { root, parent, config } = workspace(t)
  assert.ok(!existsSync("opencode.jsonc"))
  assert.ok(!existsSync("bundle/opencode.jsonc"))
  const result = execFileSync(process.execPath, ["scripts/install.mjs", "--check"], { cwd: root, encoding: "utf8" })
  assert.match(result, /opencode.jsonc: create/)
  assert.deepEqual(readdirSync(parent), ["renamed harness"])
  writeFileSync(join(root, "bundle/.agent/unlisted.md"), "unmanaged")
  install(root, noop)
  assert.equal(existsSync(join(parent, ".agent/unlisted.md")), false)
  for (const start of [parent, join(parent, "sibling"), join(parent, "other", "packages", "deep")]) {
    mkdirSync(start, { recursive: true })
    let base = start
    while (base !== parent && !existsSync(join(base, "opencode.jsonc"))) base = dirname(base)
    assert.equal(join(base, "opencode.jsonc"), config)
    const { agents, default_agent, experimental, plugins, policies } = parse(config)
    assert.deepEqual(plugins, ["./renamed harness"])
    assert.equal(resolve(base, plugins[0]), root)
    assert.equal(default_agent, "lead")
    assert.equal(experimental.subagent_depth, 2)
    assert.ok(policies.some(p => p.resource === "shell:sudo *" && p.effect === "deny"))
    assert.ok(agents.lead.permissions.some(p => p.action === "subagent" && p.resource === "orchestrator"))
    const used = new Set()
    const collect = collector()
    for (const [name, agent] of Object.entries(agents)) {
      for (const [, path] of (agent.system ?? "").matchAll(/\{file:([^}]+)\}/g)) {
        assert.ok(managed.includes(path))
        assert.equal(read(resolve(base, path)), read(join(root, "bundle", path)))
        used.add(path)
      }
      const [providerID, id] = agent.model.split("#")[0].split("/")
      const data = { sessionID: "fixture", assistantMessageID: name, agent: name, model: { providerID, id }, started: 0 }
      collect({ type: "session.step.started", data })
      assert.equal(collect({ type: "session.step.ended", data, created: 1 }).label, `${name} ${providerID}/${id}`)
    }
    assert.deepEqual(used, new Set(managed))
  }
})

test("matching pre-plugin parent is backed up exactly; private data and repeated installs are unchanged", t => {
  const { root, parent, config } = workspace(t)
  for (const name of managed) cpSync(join(root, "bundle", name), join(parent, name))
  const original = read(join(root, "bundle/opencode.jsonc.in")).replace("{\n", "{\n  // keep this local comment\n")
  writeFileSync(config, original)
  const privateFile = join(parent, ".agent/plans/local.md")
  mkdirSync(dirname(privateFile))
  writeFileSync(privateFile, "leave untouched")
  assert.equal(preflight(root).missing.length, 0)
  const backup = install(root, noop)
  assert.equal(read(backup), original)
  assert.equal(read(config), original.replace("{\n", '{\n  "plugins": ["./renamed harness"],\n'))
  const files = readdirSync(parent)
  assert.equal(install(root, noop), undefined)
  assert.deepEqual(readdirSync(parent), files)
  assert.equal(read(privateFile), "leave untouched")
})

test("late managed conflict, alternate config or different settings stop before build or parent writes", t => {
  for (const conflict of [managed.at(-1), "opencode.jsonc", "opencode.json"]) {
    const { parent, root } = workspace(t)
    const path = join(parent, conflict)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "unrelated")
    const before = readdirSync(parent, { recursive: true })
    assert.throws(() => install(root, () => assert.fail("must not build")), /Conflict/)
    assert.deepEqual(readdirSync(parent, { recursive: true }), before)
    assert.equal(read(path), "unrelated")
  }
})

test("build failure or a conflict introduced during build does not publish anything", t => {
  const { parent, root, config } = workspace(t)
  assert.throws(() => install(root, () => { throw new Error("build failed") }), /build failed/)
  assert.deepEqual(readdirSync(parent), ["renamed harness"])
  assert.throws(() => install(root, () => writeFileSync(config, "changed")), /Conflict/)
  assert.equal(read(config), "changed")
  assert.ok(!existsSync(join(parent, ".agent")))
})

test("an unmanaged template reference is rejected without reading it or installing", t => {
  const { root, parent } = workspace(t)
  const path = join(root, "bundle/opencode.jsonc.in")
  writeFileSync(path, read(path).replace("{file:.agent/style.md}", "{file:unexpected.md}"))
  assert.throws(() => install(root, noop), /Unexpected configuration/)
  assert.deepEqual(readdirSync(parent), ["renamed harness"])
})

test("rejects symlinks, including dangling targets, in managed source and destination paths", t => {
  for (const link of [".agent", ".agent/roles", ".agent/templates/task.md", "opencode.jsonc", "renamed harness/bundle/.agent/style.md"]) {
    const { parent, root } = workspace(t)
    const target = join(parent, link)
    const outside = join(parent, "unmanaged")
    mkdirSync(dirname(target), { recursive: true })
    if (existsSync(target)) rmSync(target)
    symlinkSync(outside, target)
    assert.throws(() => install(root, noop), /Unsafe path/)
    assert.ok(!existsSync(outside))
    assert.ok(!existsSync(join(parent, ".agent/protocol.md")))
  }
})
