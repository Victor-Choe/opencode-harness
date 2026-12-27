import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "vitest"
import { pathToFileURL } from "node:url"
import { agents, build, clone } from "./fixture.ts"

const { currentProfile, fingerprint: compute }: typeof import("../src/profile.js") = await import(
  join(build, "profile.js")
)

type FixtureAgent = ReturnType<typeof agents>[number]
type Agent = Omit<FixtureAgent, "model"> & {
  model: { providerID: string; id: string; variant?: string }
  instructions?: unknown
}
type Context = Parameters<typeof currentProfile>[0]
// These fixtures include intentionally incomplete and malformed registry rows.
const fingerprint = (data: Partial<Agent>[]) => compute(data as unknown as Parameters<typeof compute>[0])

test("P1a: build identity snapshots every server module once, independent of checkout and TUI", async t => {
  const a = clone(),
    b = clone()
  t.onTestFinished(a.cleanup)
  t.onTestFinished(b.cleanup)
  const dir = join(a.root, "dist")
  const read = async (root: string, tag = "") =>
    ((await import(`${pathToFileURL(join(root, "dist/profile.js"))}?${tag}`)) as typeof import("../src/profile.js"))
      .buildID
  const id = await read(a.root)
  assert.match(id, /^b1-[a-f0-9]{12}$/)
  mkdirSync(join(b.root, ".git"))
  writeFileSync(join(b.root, ".git/HEAD"), "ref: refs/heads/other")
  writeFileSync(join(b.root, "dirty"), "untracked")
  assert.equal(await read(b.root), id)
  for (const name of readdirSync(dir)) {
    const path = join(dir, name),
      bytes = readFileSync(path)
    writeFileSync(path, Buffer.concat([bytes, Buffer.from("\n")]))
    assert.equal(await read(a.root), id)
    assert.equal((await read(a.root, name)) === id, name === "tui.js", name)
    writeFileSync(path, bytes)
  }
  mkdirSync(join(dir, "unreadable.js"))
  assert.equal(await read(a.root, "failure"), "unavailable")
})

test("p1 fixes role and field order, not permission precedence; request and unrelated agents are excluded", () => {
  const data: Agent[] = agents()
  const canonical = data.map(({ id, model, system, steps, permissions }) => [
    id,
    model.providerID,
    model.id,
    model.variant,
    system,
    null,
    steps,
    permissions.map(({ action, resource, effect }) => [action, resource, effect]),
  ])
  const id = fingerprint(data)
  assert.equal(id, "p1-" + createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 12))
  const reverse = (obj: object) => Object.fromEntries(Object.entries(obj).reverse())
  const reordered = data.reverse().map(item =>
    reverse({
      ...item,
      model: reverse(item.model),
      permissions: item.permissions.map(reverse),
    }),
  )
  for (const item of reordered)
    Object.defineProperty(item, "request", {
      get() {
        throw new Error("Do not access credentials")
      },
    })
  assert.equal(fingerprint([{ id: "other" }, ...reordered]), id)
  for (const [i, role] of agents().entries()) {
    for (const change of [
      a => {
        a.model.providerID += "2"
      },
      a => {
        a.model.id += "2"
      },
      a => {
        a.model.variant += "2"
      },
      a => {
        a.instructions = "private-instructions"
      },
      a => {
        a.system += "\nnew text"
      },
      a => {
        a.steps++
      },
      a => {
        a.permissions.reverse()
      },
      a => {
        a.permissions[0]!.effect = "ask"
      },
      a => {
        a.permissions[1]!.resource += "2"
      },
      a => {
        a.permissions[0]!.action = "edit"
      },
      a => {
        Reflect.deleteProperty(a.model, "variant")
      },
      a => {
        Reflect.deleteProperty(a, "steps")
      },
    ] satisfies ((a: Agent) => void)[]) {
      const modified = agents()
      change(modified[i]!)
      const next = fingerprint(modified)
      assert.match(next!, /^p1-[a-f0-9]{12}$/, role.id)
      assert.notEqual(next, id, role.id)
    }
  }
})

test("absent qa keeps the profile calculable while a present qa retains its row", () => {
  const data: Agent[] = agents()
  const without = data.filter(item => item.id !== "qa")
  const canonical = without.map(({ id, model, system, steps, permissions }) => [
    id,
    model.providerID,
    model.id,
    model.variant,
    system,
    null,
    steps,
    permissions.map(({ action, resource, effect }) => [action, resource, effect]),
  ])
  const expected = "p1-" + createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 12)
  assert.equal(fingerprint(without), expected)
  assert.match(fingerprint(without)!, /^p1-[a-f0-9]{12}$/)
  assert.notEqual(fingerprint(without), fingerprint(data))
  assert.equal(fingerprint(data), fingerprint(agents()))
  const duplicate = [...data, { ...data.find(item => item.id === "qa") }]
  assert.equal(fingerprint(duplicate), undefined)
  for (const role of without.map(item => item.id)) {
    assert.equal(fingerprint(without.filter(item => item.id !== role)), undefined, role)
  }
})

test("every default variant retains the original p1 fingerprint for omission", () => {
  const data: Agent[] = agents()
  for (const item of data) Reflect.deleteProperty(item.model, "variant")
  const omitted = fingerprint(data)
  assert.equal(omitted, "p1-ee54f4441ec2")
  for (const { id, model } of data) {
    for (const variant of ["", "medium", "default"]) {
      model.variant = variant
      const profile = fingerprint(data)
      assert.match(profile!, /^p1-[a-f0-9]{12}$/, id)
      assert.equal(profile === omitted, variant === "default", id)
    }
  }
})

test("unresolved references in any instruction make the entire profile unknown", () => {
  const data: Agent[] = agents()
  for (const text of ["see {file:private/path} now", "prefix\n{env:PRIVATE_KEY}"]) {
    for (const instructions of [text, { selected: text, unselected: "off" }, { selected: "on", unselected: text }]) {
      data[0]!.instructions = instructions
      assert.equal(fingerprint(data), undefined)
    }
  }
})

test("p1 distinguishes absent, string and selected/unselected instructions without depending on key order", () => {
  const data: Agent[] = agents()
  const id = (instructions: unknown) => {
    data[2]!.instructions = instructions
    return fingerprint(data)
  }
  const pair = { selected: "on", unselected: "off" }
  const ids = [
    id(undefined),
    id(""),
    id("on"),
    id(pair),
    id({ ...pair, selected: "new" }),
    id({ ...pair, unselected: "new" }),
  ]
  for (const profile of ids) assert.match(profile!, /^p1-[a-f0-9]{12}$/)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(id({ unselected: "off", selected: "on" }), id(pair))
  for (const invalid of [
    null,
    true,
    1,
    [],
    ["on", "off"],
    {},
    { selected: "on" },
    { unselected: "off" },
    { ...pair, selected: 2 },
    { ...pair, unselected: null },
    { ...pair, extra: "unexpected" },
  ])
    assert.equal(id(invalid), undefined)
})

test("step and registry compare omitted and explicit default variants as equal, never as a wildcard", async () => {
  const location = { directory: "/private/project" }
  const stop = new AbortController()
  const data: Agent[] = agents()
  const ctx = {
    location,
    agent: {
      async list() {
        return { location, data }
      },
    },
  }
  const ref = (variant?: string) => ({
    providerID: "openai",
    id: "gpt-5",
    ...(variant === undefined ? {} : { variant }),
  })
  const variants = [undefined, "default", "", "medium"]
  for (const configured of variants) {
    data.find(item => item.id === "worker")!.model = ref(configured)
    for (const observed of variants) {
      const id = await currentProfile(ctx as unknown as Context, stop.signal, { agent: "worker", model: ref(observed) })
      assert.equal(id, (configured ?? "default") === (observed ?? "default") ? fingerprint(data) : "mismatch")
    }
  }
})

test("unknown if the host cannot supply a complete, resolved, local snapshot", async () => {
  const location = { directory: "/private/project" }
  const stop = new AbortController()
  const data: Agent[] = agents()
  const step = { agent: "worker", model: data.find(item => item.id === "worker")!.model }
  const lookup = (list: () => Promise<{ location: typeof location; data: Agent[] }>) =>
    currentProfile({ location, agent: { list } } as unknown as Context, stop.signal, step)
  assert.equal(await lookup(async () => ({ location, data })), fingerprint(data))
  assert.equal(await lookup(async () => ({ location: { directory: "/other" }, data })), "unavailable")
  for (const change of [
    a => a.pop(),
    a => a.push(a[0]!),
    a => {
      Reflect.deleteProperty(a[0]!, "model")
    },
    a => {
      a[2]!.system = ""
    },
    a => {
      a[1]!.system = "{file:/private/path}"
    },
    a => {
      a[3]!.steps = NaN
    },
    a => {
      Reflect.deleteProperty(a[4]!, "permissions")
    },
    a => {
      Reflect.deleteProperty(a[5]!.permissions[0]!, "resource")
    },
  ] satisfies ((a: Agent[]) => void)[]) {
    const list = agents()
    change(list)
    assert.equal(await lookup(async () => ({ location, data: list })), "incomplete")
  }
  const pending = lookup(() => new Promise(() => {}))
  stop.abort()
  assert.equal(await pending, undefined)
})
