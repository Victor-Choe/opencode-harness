import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "vitest"
import { Host } from "@opencode/plugin/host"
import { createPluginSources } from "@opencode/plugin/source"
import { clone, registry } from "./fixture.ts"

async function fixture(t: TestContext) {
  const { temp, root, cleanup } = clone()
  t.onTestFinished(cleanup)
  const repo = join(temp, "private-repo"),
    path = join(repo, "private-file")
  mkdirSync(repo)
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { cwd: repo },
    )
  git("init", "-q")
  writeFileSync(path, "private-body")
  git("add", ".")
  git("commit", "-qm", "base")
  const sources = createPluginSources(async () => {})
  t.onTestFinished(() => sources.dispose())
  const { default: server } = (await sources.read(Host.resolve({ directory: root }).server!))
    .module as typeof import("../src/index.js")
  const { hooks, tool, session } = registry()
  const parent = "ses_parent",
    child = "ses_child",
    sibling = "ses_sibling"
  const state = {
    gets: 0,
    captures: 0,
    denied: false,
    missing: false,
    forks: new Set<string>(),
    parents: new Map([
      [child, parent],
      [sibling, parent],
    ]),
    created: new Map([
      [child, Date.now()],
      [sibling, Date.now()],
    ]),
  }
  type Summary = (input: object) => Promise<string>
  let summary: Summary,
    seq = 0
  const context = {
    tool,
    session: {
      ...session,
      async get({ sessionID: id }: { sessionID: string }) {
        state.gets++
        if (state.missing) throw new Error("private-session-error")
        return {
          id,
          parentID: state.parents.get(id),
          fork: state.forks.has(id),
          time: { created: state.created.get(id) },
        }
      },
    },
    location: { directory: temp, project: { id: "private-project", canonical: temp } },
    permission: {
      async assert({ action, resources }: { action: string; resources: string[] }) {
        if (action === "harness_changes") state.captures++
        if (state.denied || action !== "harness_changes" || resources[0] !== `capture ${temp}`)
          throw new Error("private-denied")
      },
    },
    rpc: {
      async register(_: unknown, handlers: { summary: Summary }) {
        summary = handlers.summary
      },
    },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        await new Promise(done => signal.addEventListener("abort", done))
      },
    },
  }
  const cleanupServer = await server.setup(context as unknown as Parameters<typeof server.setup>[0])
  if (cleanupServer) t.onTestFinished(cleanupServer)
  const read = { path }
  const check = { command: "npm test -- private-arg", workdir: repo }
  const call = (sessionID: string, tool: string, input: object) => ({
    sessionID,
    tool,
    input,
    codemode: false,
    agent: sessionID === parent ? "lead" : "worker",
    id: `id-${++seq}`,
    messageID: `msg-${seq}`,
  })
  async function run(
    sessionID: string,
    tool = "read",
    input: object = read,
    during: () => unknown = () => {},
    exit = 0,
  ) {
    const e = call(sessionID, tool, input)
    await hooks.get("execute.before")!(e)
    await during()
    const end = {
      ...e,
      status: "completed",
      result: { content: "private-output", metadata: { status: "completed", exit } },
    }
    await hooks.get("execute.after")!(end)
    return end.result.content.slice("private-output".length)
  }
  const prompt = (sessionID: string, text = "") => hooks.get("prompt")!({ sessionID, prompt: { text } })
  return {
    hooks,
    parent,
    child,
    sibling,
    state,
    repo,
    path,
    git,
    read,
    check,
    call,
    run,
    prompt,
    async storage() {
      const data = join(root, "data")
      return (
        (await summary({})) +
        readdirSync(data)
          .map(name => readFileSync(join(data, name), "latin1"))
          .join("")
      )
    },
  }
}

test("non-checks skip family resolution without shared evidence but still observe shell writes", async t => {
  const { child, repo, path, run, state, check } = await fixture(t)
  await run(child)
  assert.deepEqual([state.gets, state.captures], [0, 0])
  const note = await run(child, "shell", { command: "wc -l private-file > count", workdir: repo }, () =>
    writeFileSync(path, "changed"),
  )
  assert.match(note, /CHANGE:.*\nCHECK: No current validation/)
  assert.deepEqual([state.gets, state.captures], [0, 2])
  await run(child, "shell", check)
  const gets = state.gets
  writeFileSync(path, "external")
  assert.match(await run(child), /test exit=0 stale/)
  assert.equal(state.gets, gets)
})

test("the first in-flight check observes a concurrent shell write even if restored before completion", async t => {
  const { child, sibling, repo, path, run, check } = await fixture(t)
  const note = await run(child, "shell", check, async () => {
    await run(sibling, "shell", { command: "private-shell", workdir: repo }, () => writeFileSync(path, "temporary"))
    writeFileSync(path, "private-body")
  })
  assert.match(note, /test exit=0 stale/)
})

test("only confirmed workspace plans omit the missing-validation hint", async t => {
  const { child, parent, repo, run, state, check } = await fixture(t)
  const plans = join(repo, "../.agent/plans"),
    path = join(plans, "task.md")
  mkdirSync(plans, { recursive: true })
  await run(child, "shell", check)
  const gets = state.gets
  await run(parent, "shell", { command: "cd private-repo; git status" })
  const note = await run(parent, "write", { path }, () => writeFileSync(path, "plan"))
  assert.match(note, /CHANGE:/)
  assert.doesNotMatch(note, /CHECK:/)
  assert.equal(state.gets, gets)
  assert.match(await run(parent), /test exit=0 current/)
  assert.match(await run(parent, "edit", { path: join(plans, "../task.md") }), /No current validation/)
  state.denied = true
  assert.match(await run(parent, "edit", { path }), /No current validation/)
  state.denied = false
  assert.match(await run(parent), /test exit=0 stale/)
  execFileSync("git", ["init", "-q"], { cwd: plans })
  assert.match(await run(parent, "edit", { path }), /No current validation/)
})

test("read/test/read/edit/read/edit/read/test reports stale once and publishes the rerun", async t => {
  const { child, check, read, run, path } = await fixture(t)
  const verify = () => run(child, "shell", check)
  const edit = (text: string) => run(child, "edit", read, () => writeFileSync(path, text))
  const notes = [
    await run(child),
    await verify(),
    await run(child),
    await edit("one"),
    await run(child),
    await edit("two"),
    await run(child),
    await verify(),
  ] as const
  assert.match(notes[1], /#1 test exit=0 current/)
  assert.match(notes[3], /CHANGE:.*\nCHECK .*#1 test exit=0 stale/)
  assert.equal(notes.join("\n").match(/#1 test exit=0 stale/g)?.length, 1)
  assert.match(notes[7], /CHECK .*#2 test exit=0 current/)
})

test("standalone checks and pure && groups report only the observed exit", async t => {
  const { run, repo, child, parent } = await fixture(t)
  const commands: [string, string][] = [
    ["test", "npm test -w pkg -- src/a"],
    ["build", "yarn run build"],
    ["lint", "bun run lint"],
    ["test", "pnpm exec vitest run apps/a --reporter=dot"],
    ["build", "pnpm --filter @org/pkg build"],
    ["lint", "pnpm exec biome check src/a.ts src/b.ts"],
    ["typecheck", "npx tsc -p ./app --noEmit"],
    ["test", "pytest -q tests/a.py::case"],
    ["test", ".venv/bin/pytest -q"],
    ["test", "uv run --frozen pytest tests"],
    ["test", "uv run python -m pytest"],
    ["lint", "ruff check ."],
    ["lint", "./.venv/bin/ruff check src"],
    ["lint", "uv run ruff check"],
    ["lint", "npx eslint src --max-warnings 0"],
    ["lint", "node_modules/.bin/eslint ."],
    ["test", "node_modules/.bin/vitest run"],
    ["test", "node_modules/.bin/jest --ci --runInBand"],
    ["typecheck", "node_modules/.bin/tsc --noEmit"],
    ["test", "go test ./..."],
    ["test", "./gradlew test --offline"],
  ]
  for (const [kind, command] of commands)
    assert.match(await run(command, "shell", { command, workdir: repo }), new RegExp(`${kind} exit=0 current`), command)
  const group = {
    command: "pnpm exec vitest run a && pnpm --filter=@org/b run build && git diff --check",
    workdir: repo,
  }
  for (const exit of [0, 7]) {
    for (const note of [await run(child, "shell", group, undefined, exit), await run(parent)]) {
      assert.match(note, new RegExp(`group exit=${exit} current`))
      assert.equal(note.match(/exit=/g)!.length, 1)
    }
  }
})

test("mixed validation prompts VERIFY without publishing or inferring exits", async t => {
  const { run, child, parent, repo } = await fixture(t)
  const prefix = "cd joahae-games; export TMPDIR=/tmp/opencode; "
  const files = "apps/story-lab/{server.ts,server/access.test.ts,useStory{,.test}.ts,README.md}"
  const checks = [
    "pnpm exec vitest run apps/story-lab",
    "pnpm --filter @joahae/story-lab build",
    `pnpm exec biome check ${files}`,
    "git diff --check",
  ]
  for (const command of [
    prefix + "pnpm exec biome check --write apps/story-lab/server/access.test.ts; " + checks.join("; "),
    prefix +
      checks.join(" && ") +
      " && git diff -U0 -- apps/story-lab/{README.md,server.ts,useStory{,.test}.ts} | grep '^@@'",
  ]) {
    const note = await run(child, "shell", { command, workdir: repo })
    assert.match(note, /VERIFY:.*workdir.*standalone.*&&/)
    assert.doesNotMatch(note + (await run(child)) + (await run(parent)), /exit=/)
  }
  for (const command of [
    "npm test || true",
    "npm test; true",
    "pytest | cat",
    "pytest && echo ok",
    "pytest &&",
    "pytest &",
    "cd elsewhere; go test ./...",
    "pytest\ntrue",
    "npm test $(true)",
    "go test >log",
    "pytest # ok",
    "pnpm exec biome check --write a",
    "biome check -w a",
    "npm run lint -- --fix",
    "pytest && pnpm lint --fix=true",
    "ruff check --fix .",
    "ruff check --exit-zero",
    "ruff check -e .",
    "uv run ruff check --add-noqa",
    "npx eslint --fix src",
    "eslint -v",
    "eslint . | tail -5",
    "node_modules/.bin/jest --watch",
    "pnpm --filter build",
    "npx tsc --noEmitOnError",
    "pytest " + "a".repeat(8192),
    Array(17).fill("pytest").join(" && "),
  ])
    assert.doesNotMatch(await run(child, "shell", { command, workdir: repo }), /exit=/, command)
  for (const command of [
    "echo 'pytest && npm test'",
    "please run go test",
    "pytestish",
    "echo ok; npm test",
    "ruff format .",
    "uv run app.py",
    "eslintrc",
  ])
    assert.doesNotMatch(await run(child, "shell", { command, workdir: repo }), /VERIFY:|exit=/)
  assert.doesNotMatch(await run(child, "shell", { command: "pytest && npm test" }), /exit=/)
  assert.doesNotMatch(await run(child, "shell", { command: "pytest", workdir: repo, background: true }), /exit=/)
  assert.doesNotMatch(await run(parent), /exit=/)
})

test("AC1 AC2 AC4 AC9: hand off only within resolved family and repo; no payloads or verdicts", async t => {
  const { run, check, child, parent, sibling, state, hooks, storage, repo, prompt } = await fixture(t)
  await prompt(sibling, `- OUTCOME_TASK: ${child}`)
  const notes = [await run(child, "shell", check, undefined, 7), await run(parent), await run(sibling)]
  for (const note of notes) assert.match(note, /test exit=7 current/)
  assert.doesNotMatch(await run("ses_other"), /exit=/)
  state.parents.set("ses_other_child", "ses_other")
  assert.doesNotMatch(await run("ses_other_child"), /exit=/)
  assert.doesNotMatch(await run(parent, "read", { path: join(repo, "..") }), /exit=/)
  state.missing = true
  state.parents.set("ses_unresolved", parent)
  assert.doesNotMatch(await run("ses_unresolved"), /exit=/)
  state.missing = false
  state.denied = true
  assert.match(await run(child, "shell", check), /test exit=0 unknown/)
  state.denied = false
  notes.push(await run(parent, "shell", check))
  assert.match(await run(child), /test exit=0 current/)
  assert.doesNotMatch(notes.join(""), /pass|success|private-/i)
  assert.doesNotMatch(await storage(), /private-/)
  await hooks.get("prompt")!({ sessionID: parent })
  assert.doesNotMatch(await run(parent), /exit=/)
  assert.doesNotMatch(await run(sibling), /exit=/)
  await run(parent, "shell", check, () => hooks.get("prompt")!({ sessionID: parent }))
  assert.doesNotMatch(await run(parent), /exit=/)
  await run(parent, "shell", check)
  const own = await run(child)
  assert.match(own, /test exit=7 current/)
  assert.doesNotMatch(own, /test exit=0/)
  state.parents.set("ses_new", parent)
  state.created.set("ses_new", Date.now())
  assert.match(await run("ses_new"), /test exit=0 current/)
})

test("AC1 AC2: intermediate parent can receive and publish but does not relay a sibling's checks", async t => {
  const { run, check, child, parent, sibling, state, prompt } = await fixture(t)
  await prompt(child, `- OUTCOME_TASK: ${sibling}`)
  state.parents.set("ses_grandchild", child)
  state.created.set("ses_grandchild", Date.now())
  await run(sibling, "shell", check)
  assert.match(await run(child), /test exit=0 current/)
  assert.doesNotMatch(await run("ses_grandchild"), /exit=/)
  await run("ses_grandchild", "shell", { ...check, command: "pnpm lint" })
  assert.match(await run(child), /lint exit=0 current/)
  assert.doesNotMatch(await run(parent), /lint exit=/)
  await run(child, "shell", { ...check, command: "bun run build" })
  assert.match(await run("ses_grandchild"), /build exit=0 current/)
})

test("mixed writes immediately mark the earlier check stale without recording their exit", async t => {
  const { run, child, parent, repo, path } = await fixture(t)
  for (const command of [
    "npm test && sed -i 's/version = 1/version = 2/' index.js",
    "pnpm exec biome check --write index.js",
  ]) {
    assert.match(await run(child, "shell", { command: "npm test", workdir: repo }), /test exit=0 current/)
    const note = await run(child, "shell", { command, workdir: repo }, () => writeFileSync(path, command), 7)
    assert.match(note, /CHANGE:.*\nCHECK .*test exit=0 stale/)
    assert.doesNotMatch(note + (await run(parent)), /exit=7/)
  }
})

test("AC3 AC4: dirty bytes, external changes, HEAD, overlapping edits, incomplete state and command exclusions", async t => {
  const { run, child, parent, sibling, check, git, path, read, prompt } = await fixture(t)
  await prompt(sibling, `- OUTCOME_TASK: ${child}`)
  const verify = () => run(child, "shell", check)
  writeFileSync(path, "dirty A")
  assert.match(await verify(), /current/)
  writeFileSync(path, "dirty B")
  assert.match(await run(parent), /test exit=0 stale/)
  assert.match(await verify(), /current/)
  git("commit", "--allow-empty", "-qm", "moved")
  assert.match(await run(sibling), /test exit=0 stale/)
  assert.match(await verify(), /current/)
  assert.match(
    await run(child, "shell", check, () => run(sibling, "edit", read, () => writeFileSync(path, "dirty C"))),
    /test exit=0 stale/,
  )
  assert.match(await verify(), /current/)
  assert.match(
    await run(parent, "shell", { ...check, command: "private-shell" }, () => writeFileSync(path, "dirty D")),
    /test exit=0 stale/,
  )
  writeFileSync(path, Buffer.alloc(1024 * 1024 + 1))
  assert.match(await verify(), /test exit=0 unknown/)
  for (const input of [
    { ...check, background: true },
    { ...check, command: "npm run build || true" },
  ])
    assert.doesNotMatch(await run("ses_other", "shell", input), /exit=/)
})

test("AC2 AC3: delayed completions cannot overwrite a newer check or cross a parent prompt", async t => {
  const { run, child, parent, check, hooks } = await fixture(t)
  const late = await run(child, "shell", check, () => run(child, "shell", check, undefined, 9))
  assert.match(late, /test exit=0 unknown/)
  assert.match(await run(parent), /test exit=9 current/)
  await run(child, "shell", check, () => hooks.get("prompt")!({ sessionID: parent }))
  assert.doesNotMatch(await run(parent), /exit=/)
})

test("AC5 AC8: transitions and deduplicated actionable gaps follow real tool outcomes", async t => {
  const { run, child, check, read, path } = await fixture(t)
  assert.match(await run(child), /EXPLORE:/)
  assert.equal(await run(child), "")
  const edit = () => run(child, "edit", read, () => writeFileSync(path, "new"))
  assert.match(await edit(), /CHANGE:.*\nCHECK: No current validation.*Run/)
  assert.equal(await edit(), "")
  assert.match(await run(child, "shell", check), /VERIFY:.*\nCHECK .*test exit=0 current/)
  assert.match(await edit(), /CHANGE:.*\nCHECK .*test exit=0 stale.*rerun/)
  assert.match(await run(child), /EXPLORE:/)
  assert.equal(await run(child), "")
})

test("AC6 AC7 AC9: stable prefix, one real read pause, recovery and no synthetic guard failures", async t => {
  const { hooks, call, read, path, child, storage } = await fixture(t)
  const before = hooks.get("execute.before")!,
    after = hooks.get("execute.after")!
  const system = [{ type: "text", text: "private-system" }]
  const baseline = structuredClone(system)
  for (const reset of ["none", "file", "prompt", "different", "lost", "pruned"]) {
    writeFileSync(path, `private-${reset}`)
    const messages: Message<string>[] = [{ role: "user", content: [{ type: "text", text: "private-user" }] }]
    let previous: typeof messages = []
    for (let i = 0; i < 4; i++) {
      const e = call(child, "read", read)
      await before(e)
      const end = { ...e, status: "completed", result: { content: "private-output".repeat(60) } }
      await after(end)
      messages.push(
        { role: "assistant", content: [{ type: "tool-call", id: e.id, name: "read", input: read }] },
        {
          role: "tool",
          content: [
            { type: "tool-result", id: e.id, name: "read", result: { type: "text", value: end.result.content } },
          ],
        },
      )
      const request = { sessionID: child, messages, system }
      const stored = structuredClone(messages)
      await hooks.get("context")!(request)
      assert.deepEqual(messages, stored)
      assert.deepEqual(system, baseline)
      assert.deepEqual(request.messages.slice(0, previous.length), previous)
      previous = structuredClone(request.messages)
      const value = previous.at(-1)!.content[0]!.result!.value
      if (i === 1) assert.match(value, /identical visible output/)
      if (i === 2) assert.match(value, /PROGRESS:/)
      if (i === 3) assert.match(value, /duplicate withheld once/)
    }
    const next = () => call(child, "read", read)
    if (reset === "file") writeFileSync(path, "private-updated")
    if (reset === "prompt") await hooks.get("prompt")!({ sessionID: child })
    if (reset === "different") await before(call(child, "read", { ...read, offset: 2 }))
    if (reset === "lost") await hooks.get("context")!({ sessionID: child, messages: messages.slice(-2), system })
    if (reset === "pruned") {
      for (const m of messages) if (m.role === "tool") m.content[0]!.result!.value = "[compacted]"
      await hooks.get("context")!({ sessionID: child, messages: messages.slice(-8), system })
    }
    if (reset === "none") {
      const e = next()
      let error: Error | undefined
      try {
        await before(e)
      } catch (err) {
        error = err as Error
      }
      assert.match(error!.message, /Paused one identical read/)
      const end = { ...e, status: "error", error: error! }
      await after(end)
      assert.doesNotMatch(end.error.message, /GUARD|private-/)
      const real = next()
      await before(real)
      const failed = { ...real, status: "error", error: error! }
      await after(failed)
      assert.doesNotMatch(failed.error.message, /GUARD/)
    }
    await before(next())
  }
  assert.doesNotMatch(await storage(), /private-/)
})

test("AC7: short grep and glob duplicates are withheld once, never new results", async t => {
  const { hooks, child } = await fixture(t)
  for (const name of ["grep", "glob"]) {
    const messages: Message<string>[] = ["a", "a", "a", "a", "a", "b"].flatMap((value, id) => [
      { role: "assistant", content: [{ type: "tool-call", name, id: `${id}`, input: { pattern: "private" } }] },
      { role: "tool", content: [{ type: "tool-result", name, id: `${id}`, result: { type: "text", value } }] },
    ])
    const request = { sessionID: child, messages, system: [] }
    await hooks.get("context")!(request)
    const text = request.messages.filter(m => m.role === "tool").map(m => m.content[0]!.result!.value)
    assert.match(text[2]!, /PROGRESS:/)
    assert.match(text[3]!, /duplicate withheld once/)
    assert.deepEqual(text.slice(4), ["a", "b"])
  }
})

type Part = { type: string; text?: string; mime?: string; uri?: string; metadata?: object; name?: string }
type Content = string | Part[]
type Message<T = Content> = {
  role: string
  content: {
    type: string
    text?: string
    name?: string
    id?: string
    input?: object
    result?: { type: string; value: T }
  }[]
}
function transcript({ hooks, call, child, read }: Awaited<ReturnType<typeof fixture>>) {
  const stored: (ReturnType<typeof call> & { result: { content: Content } })[] = []
  const history = (structured = false): Message[] =>
    structuredClone(stored).flatMap(({ id, tool: name, input, result: { content } }) => {
      // 2.6.7 projects a single text part as text. Multiple parts reach
      // context intact, even if every part is text.
      const rich = Array.isArray(content) && (structured || content.length !== 1 || content[0]!.type !== "text")
      const value = rich || typeof content === "string" ? content : content[0]!.text!
      return [
        { role: "assistant", content: [{ type: "tool-call", name, input, id }] },
        {
          role: "tool",
          content: [{ type: "tool-result", name, id, result: { type: rich ? "content" : "text", value } }],
        },
      ]
    })
  const project = async (registry = hooks, kind = "context", messages = history()) => {
    const request = { messages, sessionID: child, system: [] }
    await registry.get(kind)!(request)
    return request.messages
  }
  async function add<T extends Content>(content: T, name = "read", input: object = read, exit = 0) {
    const e = call(child, name, input)
    await hooks.get("execute.before")!(e)
    const end = {
      ...e,
      status: "completed",
      result: { content, output: { source: "private-output" }, metadata: { status: "completed", exit } },
    }
    await hooks.get("execute.after")!(end)
    stored.push(end)
    return end.result.content
  }
  return { add, project, history, last: async () => modelText((await project()).at(-1)!) }
}

// Model-visible lengths are measured only after the registered hook.
function modelText(message: Message) {
  const { type, value } = message.content[0]!.result!
  return type === "text" ? (value as string) : (value as Part[]).map(p => p.text).join("\n")
}

const parts = (...texts: string[]) => texts.map(text => ({ type: "text", text }))

test("AC6 AC12 AC13: compare 3065-char bodies, preserve new current and stale notices", async t => {
  const f = await fixture(t)
  const { add, last, project } = transcript(f)
  const text = "x".repeat(3065)
  await add(text)
  const first = await project()
  assert.match(await last(), /^x{3065}\n\nEXPLORE:/)
  await add(text)
  assert.equal((await last()).length, 98)
  assert.match(await last(), /identical visible output/)
  await f.run(f.parent, "shell", f.check)
  await add(text)
  assert.match(await last(), /identical visible output.*\n\nCHECK .*test exit=0 current/)
  writeFileSync(f.path, "external")
  await add(text)
  assert.match(await last(), /duplicate withheld once.*\n\nCHECK .*test exit=0 stale/)
  assert.deepEqual((await project()).slice(0, first.length), first)
})

test("AC7 AC12 AC13: native text arrays compress by round and arm exactly one read pause", async t => {
  for (const body of [parts("x".repeat(3065)), parts("x".repeat(1500), "y".repeat(1564))]) {
    const { add, last, history } = transcript(await fixture(t))
    const sizes = []
    for (let i = 0; i < 4; i++) {
      const stored = await add(body)
      assert.ok(Array.isArray(stored) && stored.length === 1 && stored[0]!.type === "text")
      assert.equal(history().at(-1)!.content[0]!.result!.type, "text")
      const value = await last()
      if (!i) assert.equal(value.split("\nEXPLORE:")[0], body.map(p => p.text).join("\n"))
      assert.doesNotMatch(value, /Harness:v1:/)
      sizes.push(value.length)
    }
    assert.deepEqual(sizes, [3132, 98, 225, 126])
    await assert.rejects(add(body), /Paused one identical read/)
    await add(body)
    assert.equal((await last()).length, 98)
  }
})

test("AC12 AC13 AC20: held guard notice on a duplicate lookup survives compression", async t => {
  const f = await fixture(t)
  const { add, last } = transcript(f)
  const body = parts("x".repeat(3065))
  await add(body)
  for (let i = 0; i < 2; i++) {
    const e = { ...f.call(f.child, "shell", { command: "private-command" }), codemode: true }
    await f.hooks.get("execute.before")!(e)
    await f.hooks.get("execute.after")!({
      ...e,
      status: "completed",
      result: { content: parts("failure"), metadata: { status: "completed", exit: 2 } },
    })
  }
  const stored = await add(body)
  assert.equal(stored.length, 1)
  assert.match(stored[0]!.text, /Code Mode: GUARD: Repeated failure.*\n\[Harness:v1:/)
  assert.match(await last(), /identical visible output.*\nCode Mode: GUARD: Repeated failure/)
  assert.doesNotMatch(await last(), /Harness:v1:/)
})

test("AC15 AC20 S1: replay legacy two-part notices and tolerate malformed auxiliary history", async t => {
  const f = await fixture(t)
  const { add, history, project } = transcript(f)
  const body = "x".repeat(3065)
  await add(parts(body))
  const legacy = history()
  const part = legacy[1]!.content[0]!
  const note = (part.result!.value as string).slice(body.length + 1)
  assert.equal(note.length, 107)
  part.result = { type: "content", value: parts(body, note) }
  const original = structuredClone(legacy)
  for (const kind of ["context", "compaction", "generate", "title"]) {
    const replay = await project(f.hooks, kind, legacy)
    assert.deepEqual(replay[1]!.content[0]!.result, {
      type: "content",
      value: parts(body, note.split("\n[Harness:v1:")[0]!),
    })
    assert.deepEqual(legacy, original)
    if (kind !== "context")
      await project(f.hooks, kind, [{ role: "tool", content: null as unknown as Message["content"] }])
  }
})

test("AC8 AC12 AC13: native read/edit/read/test/read sends the changed body but not its duplicate", async t => {
  const f = await fixture(t)
  const { add, last, project } = transcript(f)
  const changed = "b".repeat(3065)
  await add(parts("a".repeat(3065)))
  writeFileSync(f.path, changed)
  await add(parts("e".repeat(35)), "edit")
  await add(parts(changed))
  assert.match(await last(), /^b{3065}\nEXPLORE:/)
  await add(parts("s".repeat(33)), "shell", f.check)
  assert.match(await last(), /CHECK .*test exit=0 current/)
  await add(parts(changed))
  const values = (await project()).filter(m => m.role === "tool").map(modelText)
  assert.deepEqual(
    values.map(v => v.length),
    [3132, 174, 3132, 255, 165],
  )
  assert.match(values[4]!, /identical visible output.*\nEXPLORE:/)
  assert.doesNotMatch(values[4]!, /CHECK|Harness:v1:/)
  writeFileSync(f.path, "external")
  await add(parts(changed))
  assert.match(await last(), /identical visible output.*\nCHECK .*test exit=0 stale/)
})

test("R1 AC8: unchanged stale or missing validation appears once across read/edit transitions", async t => {
  for (const checked of [true, false]) {
    const f = await fixture(t)
    const { add, project } = transcript(f)
    if (checked) await add(parts("ok"), "shell", f.check)
    for (const name of ["read", "edit", "read", "edit"]) await add(parts("same"), name)
    const values = (await project())
      .filter(m => m.role === "tool")
      .slice(-4)
      .map(modelText)
    assert.deepEqual(
      values.map(v => v.match(/EXPLORE|CHANGE/)?.[0]),
      ["EXPLORE", "CHANGE", "EXPLORE", "CHANGE"],
    )
    assert.equal(values.filter(v => v.includes("CHECK")).length, 1)
    assert.match(values[1]!, checked ? /test exit=0 stale/ : /No current validation/)
  }
})

test("AC14 AC19 AC20: array lookalikes remain content; mixed media, guard and unmatched results stay unframed", async t => {
  const f = await fixture(t)
  const { add, history, project, last } = transcript(f)
  const body = "x".repeat(3065)
  await add(parts(body))
  const lookalike = await last()
  await add(parts(body, lookalike.slice(body.length + 1)))
  assert.equal(await last(), lookalike)
  await add(parts(body))
  assert.equal(await last(), body)
  const input = { command: "private-command", workdir: f.repo }
  for (let i = 0; i < 2; i++) await add(parts("failure", "detail"), "shell", input, 2)
  assert.match(await last(), /^failure\ndetail\nGUARD: Repeated failure/)
  await add(parts("ok"), "shell", f.check)
  const media = [
    { type: "text", text: body, metadata: { index: 0 } },
    { type: "file", mime: "image/png", uri: "private-image", metadata: { index: 1 } },
    { type: "text", text: "tail" },
    { type: "file", mime: "application/pdf", uri: "private-document", name: "attachment" },
  ]
  const before = structuredClone(media)
  const annotated = await add(media)
  assert.match(annotated.at(-1)!.text!, /EXPLORE:/)
  await add(media)
  assert.deepEqual(media, before)
  const raw = history()
  assert.match(raw[1]!.content[0]!.result!.value as string, /Harness:v1:/)
  assert.doesNotMatch(JSON.stringify(raw.slice(-8)), /Harness:v1:/)
  for (const kind of ["context", "compaction", "generate", "title"]) {
    const replay = await project(f.hooks, kind, history(true))
    assert.doesNotMatch(JSON.stringify(replay), /Harness:v1:/)
    assert.equal((replay[1]!.content[0]!.result!.value as Part[]).map(p => p.text).join("\n"), lookalike)
    for (const offset of [0, 1]) {
      const request = await project(f.hooks, kind, history().slice(offset))
      assert.doesNotMatch(JSON.stringify(request), /Harness:v1:/)
      assert.equal(request[1 - offset]!.content[0]!.result!.value, lookalike)
      for (const index of [-1, -3])
        assert.deepEqual(request.at(index)!.content[0]!.result!.value.slice(0, media.length), before)
    }
  }
})

test("AC14: literal copies of a notice and its stored boundary remain file content", async t => {
  const { add, last } = transcript(await fixture(t))
  const body = "x".repeat(3065)
  const stored = await add(body)
  const copy = await last()
  await add(copy)
  assert.equal(await last(), copy)
  await add(body)
  assert.equal(await last(), body)
  await add(stored)
  assert.equal(await last(), stored)
  await add(stored)
  assert.match(await last(), /identical visible output/)
})

test("AC6 AC15: lookup projection survives 256-entry eviction and a fresh plugin instance", async t => {
  const f = await fixture(t)
  const { add, project } = transcript(f)
  await add(parts("x".repeat(1500), "x".repeat(1564)))
  await add(parts("x".repeat(1500), "x".repeat(1564)))
  const prefix = await project()
  for (let i = 0; i < 260; i++) {
    await add("edit", "edit", { path: join(f.repo, "../plan.md") })
    await add(parts(`file ${i}`))
    await f.run(`ses_other_${i}`)
  }
  const full = await project()
  assert.deepEqual(full.slice(0, prefix.length), prefix)
  const reload = await fixture(t)
  assert.deepEqual(await project(reload.hooks), full)
})

test("AC1 AC2 AC16 AC17 AC18: latest explicit sibling links only, no relay, quoted text, fork or foreign parent", async t => {
  const { child, parent, sibling, state, run, prompt, check, path, storage } = await fixture(t)
  const other = "ses_private_other",
    foreign = "ses_foreign",
    fork = "ses_fork"
  state.parents.set(other, parent)
  state.parents.set(foreign, "ses_other_parent")
  state.parents.set(fork, parent)
  state.forks.add(fork)
  await run(child, "shell", check, undefined, 7)
  await run(other, "shell", check)
  await run(foreign, "shell", check)
  await run(fork, "shell", check)
  assert.match(await run(parent), /test exit=7 current/)
  const link = `- OUTCOME_TASK: ${child}`
  for (const text of [
    "",
    "- OUTCOME_TASK: ses_unrelated",
    `${link}, bad`,
    `> ${link}`,
    `"${link}"`,
    `\`\`\`\n${link}\n\`\`\``,
    `${link}, ${sibling}`,
    `- OUTCOME_TASK: ${foreign}`,
    `- OUTCOME_TASK: ${fork}`,
  ]) {
    await prompt(sibling, text)
    assert.doesNotMatch(await run(sibling), /exit=|same task/i)
  }
  await prompt(fork, link)
  assert.doesNotMatch(await run(fork), /exit=/)
  await prompt(sibling, `## REVIEW B\n${link}`)
  const notice = await run(sibling)
  assert.match(notice, /test exit=7 current/)
  assert.doesNotMatch(notice, /test exit=0/)
  writeFileSync(path, "dirty")
  assert.match(await run(sibling), /test exit=7 stale/)
  await prompt(sibling, "follow-up without links")
  assert.doesNotMatch(await run(sibling), /exit=/)
  assert.match(await run(sibling, "shell", check, undefined, 4), /test exit=4 current/)
  await prompt(sibling, `${link}, ${other}`)
  const both = await run(sibling)
  assert.match(both, /test exit=7 stale/)
  assert.match(both, /test exit=0 stale/)
  assert.doesNotMatch(both + (await storage()), /private[-_]/)
})

test("B1 AC1 AC8: steering preserves local evidence; resumed children can verify and share again", async t => {
  const { child, parent, run, prompt, check, read, state } = await fixture(t)
  state.created.set(child, 1)
  await run(child, "shell", check)
  await prompt(parent)
  assert.doesNotMatch(await run(child), /CHECK/)
  assert.match(await run(child, "edit", read), /test exit=0 stale/)
  assert.match(await run(child, "shell", check), /test exit=0 current/)
  assert.doesNotMatch(await run(parent), /exit=/)
  await prompt(child, "resume")
  assert.match(await run(child, "shell", check), /test exit=0 current/)
  assert.match(await run(parent), /test exit=0 current/)
  assert.match(await run(child, "edit", read), /test exit=0 stale/)
})

test("B2 AC3: overlapping edits count per checkout; unresolved writes invalidate conservatively", async t => {
  const { child, sibling, repo, read, run, check } = await fixture(t)
  const other = join(repo, "../other")
  mkdirSync(other)
  execFileSync("git", ["init", "-q"], { cwd: other })
  const during = (input: object) => run(child, "shell", check, () => run(sibling, "edit", input))
  assert.match(await during({ path: join(other, "other-file") }), /test exit=0 current/)
  assert.match(await during({ path: join(repo, "../plan.md") }), /test exit=0 current/)
  assert.match(await during(read), /test exit=0 stale/)
  assert.match(await during({}), /test exit=0 stale/)
})

test("B3 AC1 AC18: distinct workdirs and arguments preserve each result of one kind", async t => {
  const { child, parent, repo, run, check } = await fixture(t)
  const a = join(repo, "packages/a"),
    b = join(repo, "packages/b")
  for (const workdir of [a, b]) mkdirSync(workdir, { recursive: true })
  await run(child, "shell", { ...check, workdir: a }, undefined, 1)
  await run(child, "shell", { ...check, workdir: b })
  await run(child, "shell", { workdir: b, command: "npm test -- private-extra" }, undefined, 2)
  const result = await run(parent)
  for (const exit of [0, 1, 2]) assert.match(result, new RegExp(`test exit=${exit} current`))
  assert.equal(new Set(result.match(/#\d+/g)).size, 3)
  assert.doesNotMatch(result, /packages|private-|npm/)
})
