import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import fs, {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { test, vi, type TestContext } from "vitest"
import { fileURLToPath } from "node:url"
import { Host } from "@opencode/plugin/host"
import { localSource } from "@opencode/plugin/source"
import { install, managed, modules, preflight, navigationPaths } from "../scripts/install.ts"
import { build, clone } from "./fixture.ts"

const { collector }: typeof import("../src/metrics.js") = await import(join(build, "metrics.js"))
const read = (path: string) => readFileSync(path, "utf8")
const noop = () => {}
const config = "opencode.jsonc"
const source = (file: string) => join("config", file === config ? "workspace.jsonc" : file)
const files = [...managed, config]
const qa = ".agent/roles/qa.md"

function workspace(t: TestContext) {
  const { root, temp: parent, cleanup } = clone()
  t.onTestFinished(cleanup)
  for (const file of files) cpSync(source(file), join(root, source(file)))
  cpSync(source(qa), join(root, source(qa)))
  return { root, parent }
}

function write(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}

function links(parent: string) {
  for (const file of files) {
    const path = join(parent, file)
    assert.ok(!isAbsolute(readlinkSync(path)))
    assert.equal(realpathSync(path), join(parent, "vharness", source(file)))
  }
}

test("installer module list includes every source module", () => {
  const sources = readdirSync(join(process.cwd(), "src"))
    .filter(name => name.endsWith(".ts"))
    .map(name => name.slice(0, -3))
    .sort()
  assert.deepEqual([...modules].sort(), sources)
})

type Rule = { action: string; resource: string; effect: string }
type Agent = { system?: string; permissions?: Rule[]; steps?: number; mode?: string; model?: string }
type Workspace = {
  agents: Record<string, Agent>
  commands: Record<string, { agent: string; template: string }>
  policies: Rule[]
  permissions: Rule[]
  plugins: string[]
  experimental: { subagent_depth: number }
  default_agent: string
}

// Mirror V2.5.1's direct config discovery within the fixture boundary. The
// document path (not its realpath) is passed to both resolution operations.
function resolveConfig(start: string, parent: string) {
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
  const [document] = documents
  assert.ok(document)
  const base = dirname(document)
  const info: Workspace = JSON.parse(
    read(document)
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/,(\s*[}\]])/g, "$1"),
  )
  assert.deepEqual(info.plugins, ["./vharness"])
  const plugin = localSource(info.plugins[0] ?? "", base)
  assert.ok(plugin)
  const directory = fileURLToPath(plugin)
  assert.equal(directory, join(parent, "vharness"))
  const paths = Host.resolve({ directory })
  for (const [key, name] of [
    ["server", "index"],
    ["tui", "tui"],
    ["rpc", "rpc"],
  ] as const) {
    const entry = paths[key]
    assert.ok(entry)
    assert.equal(fileURLToPath(entry), join(directory, "dist", name + ".js"))
  }
  const used = new Set()
  for (const agent of Object.values(info.agents)) {
    for (const [, file] of (agent.system ?? "").matchAll(/\{file:([^}]+)\}/g)) {
      assert.ok(file && managed.includes(file))
      assert.equal(read(resolve(base, file)), read(join(directory, source(file))))
      used.add(file)
    }
  }
  assert.deepEqual(used, new Set(managed))
  return info
}

function effectiveWorkspace(t: TestContext, prepare: (parent: string) => void = noop) {
  const { root, parent } = workspace(t)
  prepare(parent)
  install(root, noop)
  const { permissions, agents, commands } = resolveConfig(root, parent)
  // V2 matches whole resources, including slashes; the last matching rule wins.
  function matches(pattern: string, value: string) {
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")
      .replaceAll("?", ".")
    return new RegExp(`^${escaped}$`).test(value) || (pattern.endsWith(" *") && value === pattern.slice(0, -2))
  }
  function effect(id: string, action: string, resource: string) {
    const rules = [...permissions, ...(agents[id]?.permissions ?? [])]
    return rules.findLast(rule => matches(rule.action, action) && matches(rule.resource, resource))?.effect ?? "allow"
  }
  function prompt(id: string) {
    const system = agents[id]?.system
    assert.ok(system)
    return system.replace(/\{file:([^}]+)\}/g, (_, file: string) => read(resolve(parent, file)).trim())
  }
  return { agents, commands, effect, parent, prompt }
}

test("linked workspace assigns models without overriding default effort", t => {
  const { agents } = effectiveWorkspace(t)
  const models = Object.fromEntries(Object.entries(agents).map(([id, agent]) => [id, agent.model]))
  assert.deepEqual(models, {
    build: undefined,
    explore: "opencode-go/muse-ember-1.1",
    general: "opencode-go/deepseek-v4.1-flash",
    compaction: "claude-agent/opus",
    lead: "openai/gpt-6.3-astra",
    solo: "openai/gpt-6.3-astra",
    orchestrator: "openai/gpt-6.3-astra",
    scout: "opencode-go/muse-ember-1.1",
    reviewer: "claude-agent/opus",
    "worker-lite": "opencode-go/muse-ember-1.1",
    worker: "opencode-go/deepseek-v4.1-flash#max",
    "worker-hard": "openai/gpt-6.3-astra#high",
  })
})

test("solo implements directly and delegates only discovery, review and coordination", t => {
  const { agents, effect } = effectiveWorkspace(t)
  assert.equal(agents.solo?.mode, "primary")
  for (const id of [...Object.keys(agents), "unknown"]) {
    const allowed = ["scout", "reviewer", "orchestrator"].includes(id)
    assert.equal(effect("solo", "subagent", id), allowed ? "allow" : "deny", id)
  }
  assert.equal(effect("solo", "edit", "src/service.py"), "allow")
  assert.equal(effect("solo", "shell", ".venv/bin/ruff check src"), "allow")
  assert.equal(effect("solo", "shell", "git push origin main"), "ask")
  assert.equal(effect("solo", "shell", "sudo ls"), "deny")
  assert.equal(effect("solo", "execute", "*"), "allow")
})

test("solo delegates independent discovery and separates direct work from worker labels", t => {
  const { prompt } = effectiveWorkspace(t)
  const solo = prompt("solo")
  assert.match(solo, /Scout: default to parallel discovery for a substantial independent question/)
  assert.match(solo, /bounded question.*continue non-overlapping work.*Keep quick lookups local/)
  assert.match(solo, /Reuse findings.*decision-critical evidence and gaps.*never repeat the full search/)
  assert.match(prompt("scout"), /concise findings with path:line or URL and uncertainties/)
  assert.match(solo, /only PASS satisfies required review.*direct reviews.*verdict, fixes and remaining gaps/)
  assert.match(
    solo,
    /harness_solo.*direct implementation only.*start.*returned `run`.*actual direct verdicts.*never retry/i,
  )
  assert.match(solo, /Never use `harness_outcome` for direct work/)
})

test("only orchestrator pilots unverified batches; assigning roles reassess repeated corrections", t => {
  const { agents, prompt } = effectiveWorkspace(t)
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent.system) continue
    const system = prompt(id)
    assert.equal(system.includes("representative task"), id === "orchestrator", id)
    assert.equal(system.includes("second or later rework"), ["lead", "orchestrator"].includes(id), id)
    if (id === "orchestrator") {
      assert.match(
        system,
        /large batch of similar tasks.*unverified shared assumption.*delegate one representative task.*shared acceptance criteria/,
      )
      assert.match(
        system,
        /Correct the shared brief.*Skip this pilot if already evidenced.*Keep unrelated ready tasks parallel/,
      )
    }
    if (id === "lead" || id === "orchestrator") {
      assert.match(
        system,
        /on every follow-up.*active assignments.*Dispatch independent ready tasks to separate workers in parallel/,
      )
      assert.match(
        system,
        /disjoint write scopes.*generated files, lockfiles and shared runtime state.*Reuse the original session/,
      )
      assert.match(
        system,
        /compare the failures.*Same cause:.*evidence.*root cause.*changed approach.*escalation\/BLOCKED/,
      )
      assert.match(system, /New or unrelated finding: normal rework.*not a retry cap/)
    }
  }
})

test("only lead and orchestrator can checkpoint or propose approved isolation", t => {
  const { agents, commands, effect } = effectiveWorkspace(t)
  for (const id of ["build", "plan", ...Object.keys(agents)]) {
    const owner = ["lead", "orchestrator"].includes(id)
    for (const action of ["list", "check", "save", "close"])
      assert.equal(
        effect(id, "harness_checkpoint", `${action} /workspace/.agent/plans/p.md`),
        owner ? "allow" : "deny",
        id,
      )
    for (const action of ["list", "check", "create", "remove", "other"]) {
      const expected = ["list", "check"].includes(action) ? "allow" : "ask"
      assert.equal(effect(id, "harness_worktree", `${action} /workspace/app`), owner ? expected : "deny", id)
    }
  }
  const resume = commands["harness-resume"],
    isolate = commands["harness-isolate"]
  assert.ok(resume && isolate)
  assert.equal(resume.agent, "lead")
  assert.match(
    resume.template,
    /harness_checkpoint.*\$ARGUMENTS.*empty, list only.*check the plan and report.*only if the user explicitly asks/,
  )
  assert.equal(isolate.agent, "lead")
  assert.match(
    isolate.template,
    /Repo: \[\$1\].*Task: \[\$2\].*Propose a harness_worktree.*Create only after explicit user approval/,
  )
})

test("only coordinators may consult classify, with all safeguards in their prompts", t => {
  const { agents, effect, prompt } = effectiveWorkspace(t)
  for (const id of ["build", "plan", ...Object.keys(agents)]) {
    const owner = id === "lead" || id === "orchestrator"
    assert.equal(effect(id, "classify", "*"), owner ? "allow" : "deny", id)
    const text = agents[id]?.system ? prompt(id) : ""
    if (!owner) {
      assert.doesNotMatch(text, /classify|jev-1\.14/i, id)
      assert.ok(!agents[id]?.permissions?.some(p => p.action === "classify" && p.effect !== "deny"), id)
      continue
    }
    assert.match(
      text,
      id === "lead"
        ? /`tools\.classify` only for ambiguous routing/
        : /direct `classify` only for uncertain subtask comparisons or missed risks/,
    )
    assert.match(text, /`classify` is an optional second opinion only, with `model: "opencode-go\/jev-1\.14"`/, id)
    assert.match(
      text,
      /Send only minimal abstract labels and questions, never secrets, private project data, user text, code or logs/,
      id,
    )
    assert.match(
      text,
      /Decide independently: never use scores to set outcomes, gates, permissions or escalations, skip required checks or add agents/,
      id,
    )
    assert.match(text, /If unavailable, slow or unsuccessful, proceed immediately without retry or substitution/, id)
  }
})

test("composed prompts gate escalation, handoffs, resume and isolated writes", t => {
  const { prompt } = effectiveWorkspace(t)
  for (const id of ["worker-lite", "worker", "worker-hard"])
    assert.match(prompt(id), /Report failing AC, error evidence.*Never repeat a failed approach.*BLOCKED/, id)
  assert.match(
    prompt("lead"),
    /Tell the user.*failed\/unrun checks.*evidence for your own failures, never internal forms/,
  )
  assert.match(prompt("orchestrator"), /on resume use the specified existing plan/)
  for (const id of ["lead", "orchestrator"]) {
    const system = prompt(id)
    assert.match(system, /GUARD: repeated failure.*only after the worker finishes.*one-tier.*BLOCKED stays blocked/)
    assert.match(system, /one tier up \(lite → worker → hard\).*Stop at hard/)
    assert.match(
      system,
      /Only for planned or long work, orchestrator owns `harness_checkpoint` in its plan.*before first edits or side effects, after milestones and before handoff.*Close/,
    )
    assert.match(system, /repo and worktree paths in `repos`.*workspace-relative/)
    assert.match(
      system,
      /Resume only on explicit request.*Check first.*before writes.*shared root artifacts, each repo and each worktree separately.*HEAD, changed paths.*Verify unfinished effects; never replay/,
    )
    assert.match(
      system,
      /opt-in, never default.*harness_worktree.*one clean repo.*explicit user approval before creating/,
    )
    assert.match(system, /TASK the absolute worktree path as workdir and WRITE_SCOPE boundary/)
    assert.match(system, /`create`'s handoff.*follow and relay it to every assignee, even on resume.*Stop if missing/)
    assert.match(
      system,
      /Review the uncommitted diff there.*commit only on the isolated branch if the user agreed.*user merges.*Recheck the main checkout.*remove only with approval, never force/,
    )
    assert.match(system, /Missing tool: do not retry.*keep the plan by hand.*do not isolate/)
  }
})

test("composed roles keep the forms they send, boundaries and independent checks", t => {
  const { agents, prompt } = effectiveWorkspace(t)
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent.system) continue
    const system = prompt(id)
    const headings = Array.from(system.matchAll(/^## ([A-Z_]+) </gm), m => m[1])
    if (headings.includes("TASK")) {
      const task = system.split("## TASK ")[1]?.split("## DISCOVERY ")[0]
      assert.ok(task)
      assert.match(task, /^<id> \| <workdir\/target> \| <goal>/)
      assert.match(task, /^- WRITE_SCOPE: <exclusive writable paths or NONE>$/m)
      assert.match(task, /READ_ONLY\?:.*\n- CONSTRAINTS\?:.*\n- ALLOWED_ACTIONS\?:/)
      assert.doesNotMatch(task, /OUTCOME_TASK|^- VERIFY:/m)
      assert.match(task, /^- AC1: <one testable condition per ID> \| <check and expected evidence>$/m)
      assert.match(system, /^- OUTCOME_TASK\?: <covered tasks>$/m)
      assert.match(
        system,
        /Same-session rework: ID, delta, affected AC and rechecks.*OUTCOME_TASK.*own line every re-review/,
      )
    }
    if (id === "lead" || id === "orchestrator") {
      assert.deepEqual(headings, ["TASK", "DISCOVERY", "REVIEW", "ESCALATION", "RESULT"], id)
      assert.match(system, /Children inherit all limits; only narrow scope.*Only orchestrator maintains the plan/)
      assert.match(system, /Keep worker, verification and reviewer sessions separate/)
      assert.match(system, /One owner per task.*never run multiple tiers on the same task in parallel/)
      assert.match(system, /worker-lite: fixed local checks.*\n- worker: default.*\n- worker-hard: direct TASK/)
      assert.match(system, /Only for ESCALATION.*after the owner finishes.*same child sessionID.*full escalation/)
      assert.match(
        system,
        /Start an independent reviewer.*CHANGES_REQUIRED.*rerun affected checks.*INCONCLUSIVE.*Only PASS/,
      )
    } else if (id === "solo") {
      assert.deepEqual(headings, ["TASK", "DISCOVERY", "REVIEW"])
    } else if (id === "scout" || id === "reviewer") {
      assert.deepEqual(headings, [id === "scout" ? "DISCOVERY_RESULT" : "REVIEW_RESULT"], id)
      assert.match(
        system,
        id === "scout"
          ? /Never edit, run commands or transmit private project data/
          : /Review independently without editing.*`git status --short` and `git diff --no-ext-diff --no-textconv HEAD` separately, exactly/,
      )
    } else {
      assert.deepEqual(headings, ["RESULT"], id)
      assert.match(
        system,
        /WRITE_SCOPE: Only listed paths are writable; READ_ONLY takes precedence.*NONE forbids edits/,
        id,
      )
      assert.match(system, /DONE requires all AC and required checks to pass.*BLOCKED.*partial results/, id)
      assert.match(system, /preserve original baseline, ID, scope and criteria.*rerun affected checks/, id)
    }
  }
})

test("round omission needs the new tool description, not just an optional schema field", t => {
  const { agents, prompt } = effectiveWorkspace(t)
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent.system) continue
    const text = prompt(id)
    const owner = id === "lead" || id === "orchestrator"
    const checks = id === "reviewer"
    assert.equal(text.match(/Omitted rounds are assigned\./g)?.length ?? 0, owner || checks ? 1 : 0, id)
    if (owner || checks) {
      assert.match(text, /In a new message omission means a new round even for a repeated verdict/, id)
      assert.match(
        text,
        /Specify rounds when they matter, especially for combined (reviews|checks) at different rounds/,
        id,
      )
      assert.match(text, /Labels never block a verdict/, id)
    }
    if (owner) {
      assert.match(
        text,
        /original worker sessionID as `task_id` through fixes and escalations.*only covered IDs as OUTCOME_TASK to reviewer/,
      )
      assert.match(
        text,
        /Rework\/review: omit `round`\/ROUND only if the `harness_outcome` description says “Omitted rounds are assigned\.” Otherwise pass `round` for rework, ROUND to reviewer \(advance per task and kind from 1\)/,
      )
      assert.match(text, /"rework".*only when sending implementation back for correction/)
      assert.match(
        text,
        /fresh-session escalation.*replacement starts.*"escalated".*`next_session_id`.*each hop in order before checks/,
      )
    } else if (checks) {
      assert.match(
        text,
        /`harness_outcome`.*supplied OUTCOME_TASK covered.*original worker sessionID as `task_id`, supplied ROUND as `round`/,
      )
      assert.match(
        text,
        /Omit `round` only if the tool description says “Omitted rounds are assigned\.” Otherwise require ROUND/,
      )
      assert.match(text, /Skip missing IDs; never retry or delay/)
    } else if (id === "solo") {
      assert.match(text, /only for settled workers in its OWNERS/i)
    } else assert.doesNotMatch(text, /harness_outcome|OUTCOME_TASK|ROUND/)
  }
  assert.match(prompt("orchestrator"), /OWNERS \(original worker sessionID and verification evidence per task\)/)
  assert.match(
    prompt("lead"),
    /once per settled worker task, including each in OWNERS.*all AC and required checks\/review/,
  )
  assert.match(prompt("reviewer"), /Attribute findings only to affected tasks/)
})

test("effective workspace permissions protect env reads and bound worker-lite operations", t => {
  const { agents, effect, parent } = effectiveWorkspace(t)
  for (const id of ["build", "plan", ...Object.keys(agents)]) {
    assert.equal(effect(id, "harness_solo", "*"), id === "solo" ? "allow" : "deny", id)
    assert.equal(
      effect(id, "harness_outcome", "*"),
      ["lead", "solo", "orchestrator", "reviewer"].includes(id) ? "allow" : "deny",
      id,
    )
    for (const path of [".env", ".env.local", "app/.env.production", "app/.env.example.bak", "test.env"])
      assert.equal(effect(id, "read", path), "deny", `${id}: ${path}`)
    for (const path of [".env.example", "app/.env.example", "app/main.ts"])
      assert.equal(effect(id, "read", path), "allow", `${id}: ${path}`)
  }
  const lite = (action: string, value: string) => effect("worker-lite", action, value)
  for (const file of ["VERSION", "pkg/version.txt"]) assert.equal(lite("edit", file), "allow")
  for (const file of [".env", "src/main.ts", "package.json", "app/package.json", "preVERSION", "version.txt.bak"])
    assert.equal(lite("edit", file), "deny")
  for (const cmd of ["git status --short", "git log -20 --oneline", "npm test", "npm run build", ".venv/bin/pytest -q"])
    assert.equal(lite("shell", cmd), "allow")
  const documented = Array.from(read(join(parent, ".agent/roles/worker-lite.md")).matchAll(/`([^`]+)`/g), m => m[1])
  assert.deepEqual(
    agents["worker-lite"]?.permissions
      ?.filter(p => p.action === "shell" && p.effect === "allow")
      .map(p => p.resource)
      .sort(),
    documented.sort(),
  )
  for (const cmd of [
    "git push",
    "git reset --hard",
    "npm install",
    "npm test -- --update",
    "node script.js",
    "rm x",
    "sudo x",
  ])
    assert.equal(lite("shell", cmd), "deny")
  for (const action of ["grep", "subagent", "external_directory", "webfetch", "any_mcp_tool"])
    assert.equal(lite(action, "worker"), "deny")
  assert.equal(effect("worker", "edit", "src/main.ts"), "allow")
  assert.equal(effect("worker", "shell", "git push origin main"), "ask")
  assert.equal(effect("lead", "edit", "src/main.ts"), "allow")
})

test("reviewer can inspect external evidence only under /tmp/opencode without write access", t => {
  const { effect } = effectiveWorkspace(t)
  assert.equal(effect("reviewer", "external_directory", "/tmp/opencode/run/*"), "allow")
  assert.equal(effect("reviewer", "external_directory", "/tmp/opencode-other/*"), "deny")
  assert.equal(effect("reviewer", "read", "/tmp/opencode/run/report.md"), "allow")
  assert.equal(effect("reviewer", "read", "/tmp/opencode/run/.env"), "deny")
  assert.equal(effect("reviewer", "edit", "/tmp/opencode/run/report.md"), "deny")
  assert.equal(effect("reviewer", "shell", "npm test"), "deny")
})

test("only ordinary worker filters specialist tools and skills while retaining coding workflows", t => {
  const { effect, prompt } = effectiveWorkspace(t)
  for (const id of ["worker", "worker-hard", "lead", "solo"]) {
    const expected = id === "worker" ? "deny" : "allow"
    for (const action of ["blender_look", "runpod_list-pods"])
      assert.equal(effect(id, action, "*"), expected, `${id}: ${action}`)
    for (const skill of [
      "cloudflare:cloudflare",
      "cloudflare:wrangler",
      "gemma-trainer",
      "haru-pose",
      "morning",
      "import-memory",
      "docs",
      "docx",
      "pptx",
      "xlsx",
      "pdf",
    ])
      assert.equal(effect(id, "skill", skill), expected, `${id}: ${skill}`)
  }
  for (const action of [
    "execute",
    "webfetch",
    "websearch",
    "playwright_browser_snapshot",
    "mobile_list_available_devices",
  ])
    assert.equal(effect("worker", action, "*"), "allow", action)
  for (const skill of [
    "frontend-design",
    "impeccable",
    "vercel-react-native-skills",
    "opencode",
    "browse:browse",
    "chrome-browser",
    "built-in-browser",
  ])
    assert.equal(effect("worker", "skill", skill), "allow", skill)
  for (const id of ["lead", "orchestrator"])
    assert.match(prompt(id), /worker-hard: direct TASK.*Runpod, Blender, Cloudflare.*Lead or solo/)
})

test("runtime detects the shared style marker in every assembled role prompt", async t => {
  const { agents, prompt } = effectiveWorkspace(t)
  const { runtime }: typeof import("../src/runtime.js") = await import(join(build, "runtime.js"))
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent.system) continue
    const diagnostics = runtime()
    const event = { system: [{ type: "text", text: prompt(id) }], messages: [] }
    diagnostics.context(event as unknown as Parameters<typeof diagnostics.context>[0])
    assert.match(diagnostics.report(), /공통 지침 표식 있음 1 · 없음 0/, id)
  }
})

test("installed roles have soft context budgets without sacrificing evidence or required review", t => {
  const { agents, prompt } = effectiveWorkspace(t)
  const budgets = {
    lead: /New briefs must suffice to start: facts, limits, observable outcomes and artifact paths/,
    orchestrator: /New briefs must suffice to start: facts, limits, observable outcomes and artifact paths/,
    scout: /Budget: 60 lines per read, 15 steps/,
    reviewer:
      /Budget: as many lines as each finding's failing scenario, impact and fix need; report all material findings/,
    "worker-lite": /Budget: 8 log lines per check in RESULT, 15 steps/,
    worker: /Budget: start with 100 lines per read/,
    "worker-hard": /Budget: as many lines as the cause, the fix's tradeoffs and the evidence per AC need/,
  }
  for (const [id, budget] of Object.entries(budgets)) {
    const system = prompt(id)
    assert.match(system, budget, id)
    assert.match(system, /No speculative fixes.*\n.*simple work together without a formal plan/)
    assert.match(system, /not repeated recaps.*\n.*low-risk handoffs.*required item/)
    assert.match(
      system,
      /Budgets are soft; configured `steps` and permissions are enforced.*targeted ranges on demand/,
      id,
    )
    assert.match(
      system,
      /Even over budget, never omit AC status or evidence.*exact errors needed for diagnosis.*safety and scope.*failures.*verification gaps.*reads needed for correctness/,
      id,
    )
    assert.match(system, /Never truncate blindly.*omissions and full output location/, id)
  }
  const workerOnly =
    /^For `worker` only \(not `worker-lite` or `worker-hard`\): 20 lines per RESULT, 8 log lines per check\.$/m
  assert.match(prompt("worker"), workerOnly)
  for (const id of ["worker-lite", "worker-hard"]) {
    const applicable = prompt(id).replace(workerOnly, "")
    assert.deepEqual(
      applicable.match(/\d+ (?:lines per RESULT|log lines per check)/g) ?? [],
      id === "worker-lite" ? ["8 log lines per check"] : [],
      id,
    )
  }
  for (const id of ["scout", "worker-lite"]) assert.equal(agents[id]?.steps, 30)
  assert.equal(agents.reviewer?.steps, 100)
  assert.equal(agents.worker?.steps, 160)
  for (const id of ["lead", "orchestrator", "worker-lite", "worker", "worker-hard"]) {
    assert.match(prompt(id), /Only listed paths are writable; READ_ONLY takes precedence/)
    assert.match(prompt(id), /RESULT <id> <status> .*baseline per repo.*changed\/new paths and outcome/)
    assert.match(prompt(id), /V1: <workdir \+ exact command or inspection>.*SKIPPED.*observed result or skip reason/)
    assert.match(
      prompt(id),
      /only if all AC and checks pass without skips, gaps or concerns.*CHECK numbers never replace evidence/,
    )
    assert.match(prompt(id), /Verify-only \(WRITE_SCOPE: NONE\) exception: DONE requires PASS or FAIL per AC/)
    assert.match(prompt(id), /each original AC id.*PASS \| FAIL \| UNVERIFIED.*check reference or reason/)
  }
  for (const id of ["lead", "orchestrator"]) {
    assert.match(
      prompt(id),
      /Require independent final review for security, auth, payments, personal data, migrations, concurrency, infrastructure, cross-service contracts and large refactors/,
    )
    assert.match(prompt(id), /Only PASS satisfies required review/)
  }
  assert.match(prompt("reviewer"), /Never approve unseen changes/)
  assert.match(prompt("reviewer"), /REVIEW_RESULT <id> <verdict> .*AC and paths inspected.*direct vs supplied evidence/)
  assert.match(prompt("reviewer"), /PASS only with adequate coverage; header alone only without findings or gaps/)
  assert.match(
    prompt("reviewer"),
    /Start with the scoped diff.*then use read\/grep for relevant sections.*Expand reads as needed/,
  )
  assert.match(prompt("reviewer"), /Shell only for exact Git fallbacks, never searches or tests/)
  assert.match(
    prompt("reviewer"),
    /re-review inspect only the delta against the same baseline.*Expand only for new risks from that delta/,
  )
  assert.match(
    prompt("orchestrator"),
    /Return one RESULT.*PLAN path.*OWNERS.*verification evidence per task.*REVIEW verdict or exemption reason.*blockers with decision evidence/,
  )
})

test("lead relates each message to the overall goal without absorbing separate requests", t => {
  const { prompt } = effectiveWorkspace(t)
  assert.match(
    prompt("lead"),
    /continues, changes or replaces that goal, or is a separate request.*Never force a separate request.*\n.*Before delegating, recheck the overall goal.*\n.*finished subtask doesn't finish the goal/,
  )
})

test("installation leaves local knowledge intact and prompts point to it only on demand", t => {
  const dir = ".agent/knowledge"
  const index = "[local fixture index](topic.md)"
  const topic = "local fixture details"
  const { agents, parent, prompt } = effectiveWorkspace(t, base => {
    write(join(base, dir, "INDEX.md"), index)
    write(join(base, dir, "topic.md"), topic)
  })
  assert.deepEqual(readdirSync(join(parent, dir)).sort(), ["INDEX.md", "topic.md"])
  assert.equal(read(join(parent, dir, "INDEX.md")), index)
  assert.equal(read(join(parent, dir, "topic.md")), topic)
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent.system) continue
    assert.doesNotMatch(agent.system, /knowledge\//, id)
    const system = prompt(id)
    assert.doesNotMatch(system, /\{file:[^}]*knowledge\/|local fixture (index|details)/, id)
    assert.match(
      system,
      /Only for cross-repo or unfamiliar project facts.*workspace-root `\.agent\/knowledge\/INDEX\.md` first, then only the relevant linked file/,
      id,
    )
    assert.match(
      system,
      /absent, unreachable, stale or contradicted by code.*use code without asking or retrying.*Mention staleness only if relevant/,
      id,
    )
    assert.match(system, /Reuse unchanged reads.*stale, incomplete or uncertain/, id)
    assert.match(system, /long logs.*diagnostic excerpts.*After compaction.*never replay side effects/, id)
    assert.match(system, /`inventory`.*only if its description says “Optional inventory”/, id)
    if (id === "lead" || id === "solo")
      assert.match(system, /`failed`\/`blocked`.*confirmed cause.*“Optional reason”/, id)
  }
})

test("both coordinators route independent verification to a fresh worker before review", t => {
  const { agents, effect, prompt } = effectiveWorkspace(t)
  assert.equal(agents.qa, undefined)
  for (const id of ["lead", "orchestrator"]) {
    assert.equal(effect(id, "subagent", "qa"), "deny", id)
    const system = prompt(id)
    assert.doesNotMatch(system, /\bqa\b/i, id)
    const routing = system.split("### Independent verification")[1]?.split("### Review")[0]
    assert.ok(routing)
    assert.match(
      routing,
      /The implementation owner runs routine checks.*fresh worker session that did not implement the change a TASK/,
    )
    assert.match(
      routing,
      /explicit independent test requests.*high-risk integration.*unresolved runtime.*material behavior changes.*negative.*boundary.*regression.*Skip routine duplicate/s,
    )
    assert.match(
      routing,
      /WRITE_SCOPE: NONE\. Verify only\..*repo roots.*paths.*per AC.*expected behavior.*test evidence.*unresolved scenarios/,
    )
    assert.match(
      routing,
      /verify-only session is not an escalation and is never linked as one.*final label says whether the check was completed, not whether the checked code passed.*use no live or external services or credentials, install nothing and update no snapshots/,
    )
    assert.match(
      routing,
      /confirmed failures.*implementation owner as `rework`.*coverage gaps separately.*feasible fixes or test additions.*in scope.*Missing evidence isn't failure/,
    )
    assert.match(
      routing,
      /Pass results and gaps to the reviewer.*independent verification does not replace required review/,
    )
  }
})

test("navigation MCPs expose only lookups to roles that search code", t => {
  const { agents, effect } = effectiveWorkspace(t)
  for (const id of ["plan", ...Object.keys(agents)]) {
    const allowed = ["build", "lead", "solo", "orchestrator", "scout", "reviewer", "worker", "worker-hard"].includes(id)
    for (const action of [
      "codenav_lsp_goto_definition",
      "codenav_lsp_find_references",
      "codenav_lsp_document_symbols",
      "codenav_lsp_workspace_symbols",
      "codenav_lsp_diagnostics",
      "astgrep_find_code",
    ])
      assert.equal(effect(id, action, "*"), allowed ? "allow" : "deny", `${id}: ${action}`)
    for (const action of [
      "codenav_lsp_rename",
      "codenav_lsp_format_document",
      "codenav_lsp_code_actions",
      "codenav_lsp_start_server",
      "astgrep_find_code_by_rule",
      "astgrep_future",
    ])
      assert.equal(effect(id, action, "*"), "deny", `${id}: ${action}`)
  }
})

test("read-only Git tools are denied globally and allowed only for the intended roles", t => {
  const { agents, effect } = effectiveWorkspace(t)
  const allowed = ["lead", "solo", "orchestrator", "scout", "worker-lite", "worker", "worker-hard", "reviewer"]
  const resources = {
    harness_repos: "/workspace",
    harness_status: "/workspace",
    harness_diff: "combined /workspace/repo",
    harness_changes: "capture /workspace",
  }
  const ids = new Set(["build", "plan", "qa", ...Object.keys(agents)])
  for (const id of ids) {
    for (const [action, resource] of Object.entries(resources)) {
      assert.equal(effect(id, action, resource), allowed.includes(id) ? "allow" : "deny", `${id}: ${action}`)
    }
  }
  for (const id of allowed) {
    assert.equal(effect(id, "harness_diff", "staged /workspace/repo"), "allow", id)
    assert.equal(effect(id, "harness_changes", "compare /workspace"), "allow", id)
  }
})

test("style prefers read-only Git tools once with each role's existing Git fallback", t => {
  const { agents, parent, prompt } = effectiveWorkspace(t)
  assert.equal(
    read(join(parent, ".agent/style.md")).match(
      /Prefer `harness_repos`, `harness_status`, `harness_diff` and `harness_changes` before repeated repo discovery or Git shell\. If one is missing or a repo is skipped, use this role's existing Git commands\./g,
    )?.length,
    1,
  )
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent.system) continue
    const system = prompt(id)
    assert.equal(
      system.match(/Prefer `harness_repos`, `harness_status`, `harness_diff` and `harness_changes`/g)?.length,
      1,
      id,
    )
    assert.match(system, /If one is missing or a repo is skipped, use this role's existing Git commands/, id)
  }
  assert.match(
    prompt("reviewer"),
    /Review independently without editing.*Run `git status --short` and `git diff --no-ext-diff --no-textconv HEAD` separately, exactly/,
  )
  assert.doesNotMatch(read(join(parent, ".agent/roles/worker-lite.md")), /harness_/)
})

test("resolved config has no qa agent, route, permission or labeling guidance", t => {
  const { agents, effect, prompt, parent } = effectiveWorkspace(t)
  assert.equal(agents.qa, undefined)
  for (const id of ["lead", "orchestrator", "scout", "worker-lite", "worker", "worker-hard", "reviewer"]) {
    assert.equal(effect(id, "subagent", "qa"), "deny", id)
    assert.doesNotMatch(prompt(id), /\bqa\b/i, id)
  }
  const protocol = read(join(parent, ".agent/protocol.md"))
  assert.doesNotMatch(protocol, /\bqa\b/i)
  assert.match(protocol, /The implementation owner runs routine checks\./)
  assert.match(protocol, /fresh worker session that did not implement the change a TASK/)
  assert.match(protocol, /WRITE_SCOPE: NONE\. Verify only\./)
  assert.match(
    protocol,
    /verify-only session is not an escalation and is never linked as one\. Its own final label says whether the check was completed, not whether the checked code passed\. Verify-only sessions use no live or external services or credentials, install nothing and update no snapshots\./,
  )
  assert.match(protocol, /confirmed failures to the implementation owner as `rework`/)
  assert.match(
    protocol,
    /results and gaps to the reviewer; independent verification does not replace required review\./,
  )
  const task = read(join(parent, ".agent/templates/task.md"))
  const [instructions] = task.split("## DISCOVERY")
  assert.ok(instructions)
  assert.doesNotMatch(instructions, /OUTCOME_TASK/)
  assert.match(task, /## REVIEW <id> → reviewer[\s\S]*- OUTCOME_TASK\?: <covered tasks>/)
  assert.match(read(join(parent, "vharness", source(qa))), /^> Deprecated:/)
})

test("setup refuses both unmanaged JSON and JSONC without touching either", t => {
  const { root, parent } = workspace(t)
  const home = `${parent}-home`
  const preview = () =>
    spawnSync(process.execPath, ["scripts/install.ts", "--check"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    })
  const json = join(parent, "opencode.json")
  write(json, "private-json")
  write(join(parent, config), "private-jsonc")
  const conflict = preview()
  assert.equal(conflict.status, 1)
  assert.match(conflict.stderr, /Conflicting config: .*opencode\.json\nNo automatic merge or replacement/)
  assert.throws(() => install(root, () => assert.fail("must stop before build")), /Conflicting config/)
  assert.equal(read(json), "private-json")
  rmSync(json)
  assert.equal(JSON.parse(read(join(root, "package.json"))).scripts["check:setup"], "node scripts/install.ts --check")
  assert.match(preview().stderr, /Conflicting config/)
  assert.equal(read(join(parent, config)), "private-jsonc")
  rmSync(join(parent, config))
  const { stdout, stderr, status } = preview()
  assert.equal(status, 0)
  assert.ok(!stdout.includes(home))
  assert.ok(stdout.includes(join(parent, ".opencode/opencode.jsonc")))
  assert.ok(stdout.includes(join(root, ".tools/navigation/node_modules/lsp-mcp-server/dist/index.js")))
  assert.ok(stdout.includes(join(root, ".tools/bin/ast-grep-server")))
  assert.ok(stdout.includes(join(root, ".tools/lsp-mcp/config.json")))
  assert.doesNotMatch(stdout + stderr + conflict.stderr, /private-json/)
  assert.deepEqual(readdirSync(parent), ["vharness"])
})

test("dry run is read-only; linked workspace survives relocation, including clone and config descendants", t => {
  const { root, parent } = workspace(t)
  assert.ok(!existsSync(config) && !existsSync(join("config", config)))
  const check = execFileSync(process.execPath, ["scripts/install.ts", "--check"], { cwd: root, encoding: "utf8" })
  assert.match(check, /opencode.jsonc: create -> vharness\/config\/workspace.jsonc/)
  assert.deepEqual(readdirSync(parent), ["vharness"])
  write(join(root, "config/.agent/unlisted.md"), "not managed")
  install(root, noop)
  assert.ok(!existsSync(join(parent, ".agent/unlisted.md")))
  links(parent)
  write(join(root, source(".agent/roles/lead.md")), "updated after pull")
  assert.equal(read(join(parent, ".agent/roles/lead.md")), "updated after pull")
  const path = join(root, source(config))
  write(path, read(path).replace('"steps": 40', '"steps": 41'))
  const moved = parent + "-moved"
  renameSync(parent, moved)
  t.onTestFinished(() => rmSync(moved, { recursive: true, force: true }))
  links(moved)
  for (const name of [".", "sibling", "sibling/packages/deep", "vharness", "vharness/config/.agent"]) {
    const start = join(moved, name)
    mkdirSync(start, { recursive: true })
    const { agents, default_agent, experimental, policies } = resolveConfig(start, moved)
    assert.equal(default_agent, "lead")
    assert.equal(agents.lead?.steps, 41)
    assert.equal(experimental.subagent_depth, 2)
    assert.ok(policies.some(p => p.resource === "shell:sudo *" && p.effect === "deny"))
    assert.ok(agents.lead.permissions?.some(p => p.action === "subagent" && p.resource === "orchestrator"))
    const collect = collector()
    for (const [agent, value] of Object.entries(agents)) {
      if (agent === "build") continue // Permissions only; OpenCode selects its model.
      const model = value.model?.split("#")[0]
      assert.ok(model)
      const [providerID, id] = model.split("/")
      const data = { sessionID: "fixture", assistantMessageID: agent, agent, model: { providerID, id }, started: 0 }
      type Event = Parameters<typeof collect>[0]
      collect({ type: "session.step.started", data } as Event)
      assert.equal(
        collect({ type: "session.step.ended", data, created: 1 } as unknown as Event)?.label,
        `${agent} ${providerID}/${id}`,
      )
    }
  }
})

test("reinstall replaces managed files, broken links and stale outputs but preserves unrelated files and all WAL history", t => {
  const { root, parent } = workspace(t)
  const { base, local } = navigationPaths(parent)
  const keep = [
    ".agent/plans/keep.md",
    ".agent/knowledge/index.md",
    ".agent/roles/custom.md",
    ".agent/templates/user.md",
    "outside",
    "vharness/data/other.db",
    "vharness/data/harness.db-journal.fixture",
    "vharness/.git/fixture",
    "vharness/src/edited.ts",
  ]
  for (const f of keep) write(join(parent, f), "unchanged")
  const dir = join(root, "data"),
    db = new DatabaseSync(join(dir, "harness.db"))
  t.onTestFinished(() => db.close())
  db.exec(
    "PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE history(id);INSERT INTO history VALUES(1),(2)",
  )
  assert.ok(lstatSync(join(dir, "harness.db-wal")).size > 0)
  const hashes = () =>
    [
      ...keep.map(f => join(parent, f)),
      ...readdirSync(dir)
        .filter(f => f !== "navigation")
        .map(f => join(dir, f)),
    ].map(f => createHash("sha256").update(readFileSync(f)).digest("hex"))
  const before = hashes()
  const outside = join(parent, "outside")
  const compile = (_: string, stage: string) => {
    for (const f of ["dist", "node_modules"]) write(join(stage, f, "current"), "ok")
    return ["dist", "node_modules"]
  }
  const provision = () => {
    write(join(base, "current"), "ok")
    return "{}"
  }
  for (let i = 0; i < 2; i++) {
    if (i) {
      for (const f of [".agent/style.md", ".agent/protocol.md", ".agent/roles/lead.md", config]) rmSync(join(parent, f))
      write(join(parent, ".agent/style.md"), "custom")
      symlinkSync("broken", join(parent, ".agent/protocol.md"))
      symlinkSync(outside, join(parent, ".agent/roles/lead.md"))
      symlinkSync("opencode-harness/config/workspace.jsonc", join(parent, config))
      symlinkSync("../../vharness/config/.agent/roles/qa.md", join(parent, qa))
      for (const f of ["dist", "node_modules", ".tools"]) symlinkSync(outside, join(root, f, "stale"))
      write(local, "old")
    }
    const legacy = join(dir, "navigation/lsp-mcp/config.json")
    write(legacy, "old")
    install(root, compile, provision)
    assert.ok(!existsSync(legacy))
    links(parent)
    assert.equal(read(local), "{}")
    for (const f of ["dist", "node_modules", ".tools"]) assert.deepEqual(readdirSync(join(root, f)), ["current"])
    assert.ok(!lstatSync(join(parent, qa), { throwIfNoEntry: false }))
    assert.deepEqual(hashes(), before)
    assert.ok(!readdirSync(root).some(f => f.startsWith(".fixtures-build-")))
  }
  assert.deepEqual(
    db
      .prepare("SELECT id FROM history ORDER BY id")
      .all()
      .map(row => row.id),
    [1, 2],
  )
})

test("retired qa only removes harness links; no unrelated root config link is replaced", t => {
  const { parent, root } = workspace(t),
    path = join(parent, qa)
  write(path, "user")
  install(root, noop)
  assert.equal(read(path), "user")
  rmSync(path)
  symlinkSync("other", path)
  install(root, noop)
  assert.equal(readlinkSync(path), "other")
  rmSync(join(parent, config))
  symlinkSync("outside", join(parent, config))
  assert.throws(() => install(root, noop), /Conflicting config/)
  assert.equal(readlinkSync(join(parent, config)), "outside")
})

test("tool failure restores previous trees; a retry tolerates interrupted installation remnants", t => {
  const { parent, root } = workspace(t),
    { base, local } = navigationPaths(parent)
  write(join(base, "old"), "tools")
  write(local, "user")
  write(join(root, "node_modules/old"), "dependencies")
  const old = read(join(root, "dist/index.js"))
  const compile = (_: string, stage: string) => {
    write(join(stage, "dist/index.js"), "new")
    write(join(stage, "node_modules/new"), "dependencies")
    return ["dist", "node_modules"]
  }
  assert.throws(
    () =>
      install(root, compile, () => {
        write(join(base, "partial"), "failed")
        throw new Error("tool failure")
      }),
    /tool failure/,
  )
  assert.equal(read(join(root, "dist/index.js")), old)
  assert.equal(read(join(base, "old")), "tools")
  assert.equal(read(local), "user")
  assert.equal(read(join(root, "node_modules/old")), "dependencies")
  renameSync(join(root, "node_modules"), join(root, ".fixtures-build-interrupted"))
  write(join(base, "partial"), "failed")
  install(root, compile, () => "{}")
  links(parent)
  assert.equal(read(join(root, "dist/index.js")), "new")
  assert.deepEqual(readdirSync(base), [])
})

test("unsafe ancestors, linked sources, directory collisions and alternate configs stop before build", t => {
  for (const file of [
    ".agent",
    ".agent/roles",
    ".agent/templates",
    ".opencode",
    "vharness/data",
    "vharness/data/navigation",
    "vharness/.tools",
    "opencode.json",
    "vharness/config",
    "vharness/config/.agent",
    "vharness/config/.agent/style.md",
    "vharness/dist",
    "vharness/node_modules",
    "vharness/opencode.jsonc",
  ]) {
    const { parent, root } = workspace(t)
    const path = join(parent, file)
    const outside = join(parent, "outside")
    mkdirSync(dirname(path), { recursive: true })
    if (existsSync(path)) renameSync(path, outside)
    else mkdirSync(outside)
    if (lstatSync(outside).isDirectory()) write(join(outside, "keep"), "unchanged")
    symlinkSync(outside, path)
    assert.throws(() => install(root, () => assert.fail("must not compile")), /Unsafe|Conflicting/)
    assert.ok(!existsSync(join(parent, config)))
    assert.equal(readlinkSync(path), outside)
    if (lstatSync(outside).isDirectory()) assert.equal(read(join(outside, "keep")), "unchanged")
  }
  for (const conflict of ["opencode.json", config, ".agent/roles/lead.md"]) {
    const { parent, root } = workspace(t)
    const path = join(parent, conflict)
    if (conflict === "opencode.json") write(path, "other")
    else mkdirSync(path, { recursive: true })
    assert.throws(() => install(root, noop), /Unsafe|Conflicting/)
    assert.ok(!existsSync(join(parent, ".agent/style.md")))
  }
})

test("foreign-owned output blocks installation before compilation", t => {
  const { root } = workspace(t)
  const path = join(root, "dist/index.js")
  const original = lstatSync(path)
  const real = fs.lstatSync
  vi.spyOn(fs, "lstatSync").mockImplementation(((file: string, options: Parameters<typeof fs.lstatSync>[1]) =>
    file === path ? Object.assign(original, { uid: original.uid + 1 }) : real(file, options)) as typeof fs.lstatSync)
  assert.throws(() => install(root, () => assert.fail("must not build")), /Unsafe owner/)
})

test("rejects hardlinks, renamed clones, unmanaged references and non-local plugin paths", t => {
  const { root, parent } = workspace(t)
  linkSync(join(root, "package.json"), join(parent, config))
  assert.throws(() => install(root, noop), /Unsafe file/)
  rmSync(join(parent, config))
  const file = join(root, source(config))
  const original = read(file)
  for (const invalid of [
    original.replace("{file:.agent/style.md}", "{file:unexpected.md}"),
    original.replace("./vharness", "vharness"),
  ]) {
    write(file, invalid)
    assert.throws(() => install(root, noop), /Unexpected workspace/)
  }
  assert.throws(() => preflight(`${root}/../vharness`), /Unsafe installation location/)
  const renamed = join(parent, "renamed")
  renameSync(root, renamed)
  assert.throws(() => install(renamed, noop), /Unsafe installation location/)
  assert.deepEqual(readdirSync(parent), ["renamed"])
})

test("setup refuses home, global config paths, Git checkouts and writable shared parents", t => {
  const { parent, root } = workspace(t)
  for (const key of ["HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_DIR"]) {
    assert.throws(
      () =>
        execFileSync(process.execPath, ["scripts/install.ts", "--apply"], {
          cwd: root,
          env: { ...process.env, [key]: parent },
          stdio: "pipe",
        }),
      /Unsafe installation location/,
    )
  }
  fs.chmodSync(parent, 0o777)
  assert.throws(() => install(root, noop), /Unsafe directory/)
  fs.chmodSync(parent, 0o700)
  mkdirSync(join(parent, ".git"))
  assert.throws(() => install(root, noop), /Git checkout/)
  assert.ok(!existsSync(join(parent, config)))
})

test("build failure or a workspace edit during compilation cannot disturb the active plugin", t => {
  const { parent, root } = workspace(t)
  const path = join(root, "dist/index.js")
  const before = read(path)
  assert.throws(
    () =>
      install(root, (_, stage) => {
        write(join(stage, "dist/index.js"), "partial")
        throw new Error("build failed")
      }),
    /build failed/,
  )
  assert.deepEqual(readdirSync(parent), ["vharness"])
  assert.throws(() => install(root, () => write(join(parent, config), "new")), /Conflicting config/)
  assert.equal(read(join(parent, config)), "new")
  assert.equal(read(path), before)
  assert.ok(!existsSync(join(parent, ".agent")))
})

test("late link failure restores old regular files, stale links and active build and removes new entries", t => {
  const { parent, root } = workspace(t)
  const path = join(parent, config)
  symlinkSync("opencode-harness/config/workspace.jsonc", path)
  write(join(parent, ".agent/style.md"), "old style")
  symlinkSync("missing", join(parent, ".agent/protocol.md"))
  const output = join(root, "dist/index.js")
  const original = read(output)
  vi.spyOn(fs, "symlinkSync").mockImplementation((target, dest) => {
    if (dest === path) throw new Error("injected failure")
    symlinkSync(target, dest)
  })
  assert.throws(
    () =>
      install(root, (_, stage) => {
        write(join(stage, "dist/index.js"), "replacement")
        return ["dist"]
      }),
    /injected failure/,
  )
  assert.equal(readlinkSync(path), "opencode-harness/config/workspace.jsonc")
  assert.equal(read(join(parent, ".agent/style.md")), "old style")
  assert.equal(readlinkSync(join(parent, ".agent/protocol.md")), "missing")
  assert.deepEqual(readdirSync(join(parent, ".agent")).sort(), ["protocol.md", "style.md"])
  assert.equal(read(output), original)
})
