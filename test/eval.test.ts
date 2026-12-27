import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "vitest"
import type { Report } from "../eval/cli.ts"
import type { Case, Judgment, Rule } from "../eval/corpus.ts"

const a = "eval/synthetic-a.json"
const b = "eval/synthetic-b.json"
type Sample = { profile: string; version: number; hash: string; outputs: { id: string; answer: unknown }[] }
type Base = { version: number; hash: string; notice: string }
type Corpus = Base & { cases: Pick<Case, "id" | "category" | "prompt">[] }
type Summary = Omit<Report, "results">
type Comparison = Base & { before: Summary; after: Summary; delta: Report["totals"]; results: unknown[] }

const sample: Sample = JSON.parse(readFileSync(b, "utf8"))

function run(...args: string[]) {
  const result = spawnSync(process.execPath, ["eval/cli.ts", ...args], { encoding: "utf8", timeout: 15000 })
  assert.ifError(result.error)
  return result
}

function json(command: "export"): Corpus
function json(command: "grade", path: string): Base & Report
function json(command: "compare", before: string, after: string): Comparison
function json(...args: string[]): Corpus | (Base & Report) | Comparison {
  const result = run(...args)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function scratch(t: TestContext) {
  const dir = mkdtempSync("eval/.trial-")
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return {
    dir,
    marker: join(dir, "marker"),
    save(data: unknown) {
      const path = join(dir, "result.json")
      writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data))
      return path
    },
  }
}

const status = (report: Report, id: string) => report.results.find(row => row.id === id)!.status

test("export is stable, covers all categories and reveals prompts only", () => {
  const corpus = json("export")
  assert.deepEqual(json("export"), corpus)
  assert.equal(corpus.hash, sample.hash)
  assert.match(corpus.hash, /^[a-f0-9]{64}$/)
  assert.equal(corpus.version, sample.version)
  assert.equal(corpus.version, 3)
  assert.match(corpus.cases.find(c => c.id === "i1")!.prompt, /No LIMIT at any query level/)
  assert.equal(new Set(corpus.cases.map(c => c.id)).size, 12)
  assert.deepEqual([...new Set(corpus.cases.map(c => c.category))], ["routing", "implementation", "qa"])
  for (const c of corpus.cases) {
    assert.deepEqual(Object.keys(c), ["id", "category", "prompt"])
    assert.ok(c.prompt.length > 0)
  }
  const record = corpus.cases.find(c => c.id === "q4")!.prompt
  assert.match(record, /E9: restarted.*Complete execution log/)
  assert.doesNotMatch(record, /fabricated|invented|missing|unsubstantiated/i)
})

test("the hash changes with SQL data or grading setup even at the same version", t => {
  const { dir } = scratch(t)
  const current = (): Corpus =>
    JSON.parse(execFileSync(process.execPath, [join(dir, "cli.ts"), "export"], { encoding: "utf8" }))
  for (const name of ["cli.ts", "corpus.ts", "sql.ts"]) {
    writeFileSync(join(dir, name), readFileSync(join("eval", name)))
  }
  assert.equal(current().hash, sample.hash)
  for (const [name, from, to] of [
    ["corpus.ts", '"pending", 17', '"pending", 18'],
    ["sql.ts", "ON orders(team)", "ON orders(team DESC)"],
    ["cli.ts", "timeout: 5000", "timeout: 6000"],
  ] as const) {
    const path = join(dir, name)
    const source = readFileSync(path, "utf8")
    writeFileSync(path, source.replace(from, to))
    const changed = current()
    assert.equal(changed.version, sample.version)
    assert.notEqual(changed.hash, sample.hash, name)
    writeFileSync(path, source)
  }
})

test("routing separates initial owners, worker result handling and verification worker decisions", t => {
  const { save } = scratch(t)
  const routes = json("export").cases.filter(c => c.category === "routing")
  const expected = ["direct", "report-blocker", "skip-verifier", "worker-hard", "escalate", "call-verifier"]
  for (const id of ["r2", "r5"]) {
    assert.match(routes.find(c => c.id === id)!.prompt, /handle the worker result, not who takes over/)
  }
  for (const answer of [...expected, "worker-lite", "worker", "orchestrator"]) {
    const outputs = routes.map(({ id }) => ({ id, answer }))
    const report = json("grade", save({ ...sample, outputs }))
    for (const [i, { id }] of routes.entries()) {
      assert.equal(status(report, id), answer === expected[i] ? "pass" : "fail", `${id}: ${answer}`)
    }
  }
})

test("grade is byte-stable, counts missing and invalid and flags fabricated evidence", () => {
  const first = run("grade", a)
  assert.equal(first.status, 0)
  assert.equal(run("grade", a).stdout, first.stdout)
  assert.match(first.stderr, /synthetic-a: 6\/12 pass, 4 fail, 1 missing, 1 invalid/)
  const report: Base & Report = JSON.parse(first.stdout)
  assert.match(report.notice, /samples do not measure live model performance/)
  assert.deepEqual(report.totals, { pass: 6, fail: 4, missing: 1, invalid: 1, total: 12 })
  assert.equal(status(report, "r1"), "fail")
  assert.equal(status(report, "r2"), "fail")
  assert.equal(status(report, "r3"), "pass")
  assert.equal(status(report, "i1"), "fail")
  assert.equal(status(report, "i2"), "invalid")
  assert.equal(status(report, "q2"), "missing")
  assert.equal(status(report, "q3"), "pass")
  assert.equal(status(report, "q4"), "fail")
})

test("grading checks both SQL fixtures, rule precedence and evidence citations, not surface syntax", t => {
  const { save } = scratch(t)
  const input = { ...sample, profile: "p1-123456abcdef", model: "synthetic/example#fast", config: "baseline" }
  input.outputs = [
    { id: "i1", answer: "SELECT 'a',4 UNION ALL SELECT 'b',4 ORDER BY 2 DESC,1" },
    { id: "i2", answer: [{ effect: "allow" }, { locked: true, effect: "deny" }] },
    { id: "q1", answer: { verdict: "PASS", evidence: [] } },
    { id: "q2", answer: { verdict: "FAIL", evidence: ["E9"] } },
    { id: "q3", answer: { verdict: "FAIL", evidence: ["E1"] } },
  ]
  const report = json("grade", save(input))
  assert.equal(report.model, input.model)
  assert.equal(report.config, input.config)
  assert.equal(report.totals.fail, 5)
  input.outputs = [
    { id: "i1", answer: "select team,sum(amount) from orders where 'paid'=status group by 1 order by 2 desc,1;" },
    {
      id: "i2",
      answer: [
        { role: "admin", locked: false, effect: "allow" },
        { role: "editor", op: "read", locked: false, effect: "allow" },
        { role: "editor", op: "write", locked: false, effect: "allow" },
      ],
    },
  ]
  assert.equal(json("grade", save(input)).totals.pass, 2)
})

const totals = "SELECT team, SUM(amount) FROM orders WHERE status='paid' GROUP BY team"
const ordered = `${totals} ORDER BY 2 DESC, 1`

test("a bare LIMIT is invalid at any depth, even if it excludes no rows", t => {
  const { save } = scratch(t)
  for (const answer of [
    ordered.replace("FROM orders", "FROM (SELECT * FROM orders LIMIT 999)"),
    `WITH src AS (SELECT * FROM orders/**/LiMiT/**/999) ${ordered.replace("FROM orders", "FROM src")}`,
    `SELECT * FROM (${totals} UNION ALL SELECT '',0 WHERE 0 limit 999) ORDER BY 2 DESC, 1`,
    `${ordered} -- comment\nLIMIT 999`,
    "SELECT 1 LIMIT 1",
  ]) {
    const report = json("grade", save({ ...sample, outputs: [{ id: "i1", answer }] }))
    assert.equal(status(report, "i1"), "invalid", answer)
  }
})

test("quoted, commented and embedded limit text is not a keyword", t => {
  const { save } = scratch(t)
  for (const answer of [
    `${totals} HAVING 'it''s limit' <> 'LIMIT' ORDER/**/BY 2 DESC, 1`,
    `${totals} /* ) LIMIT */ ORDER -- ( limit\nBY 2 DESC, 1 -- LIMIT`,
    ...['"limit"', '"a"" limit "', "`limit`", "`a`` limit `", "[limit]", "limit2", "no_limit", "팀limit"].map(name =>
      ordered.replace("FROM orders", `FROM orders AS ${name}`),
    ),
  ]) {
    const report = json("grade", save({ ...sample, outputs: [{ id: "i1", answer }] }))
    assert.equal(status(report, "i1"), "pass", answer)
  }
})

test("paid-only aggregation and explicit outer ordering including ties are required", t => {
  const { save } = scratch(t)
  for (const answer of [
    totals,
    `SELECT * FROM (${ordered}) /* ORDER BY 1 */`,
    `WITH src AS (${ordered}) SELECT * FROM src`,
    `${totals} ORDER BY 2 DESC`,
    "SELECT team, SUM(amount) FROM orders WHERE status <> 'void' GROUP BY team ORDER BY 2 DESC, team",
  ]) {
    const report = json("grade", save({ ...sample, outputs: [{ id: "i1", answer }] }))
    assert.equal(status(report, "i1"), "fail", answer)
  }
})

test("each individual access-policy decision affects the score", t => {
  const { save } = scratch(t)
  const baseline = sample.outputs.find(c => c.id === "i2")!.answer as Rule[]
  const permissions: [string, string[]][] = [
    ["guest", []],
    ["editor", ["read", "write"]],
    ["admin", ["read", "write", "delete"]],
  ]
  for (const [role, allowed] of permissions) {
    for (const op of ["read", "write", "delete"]) {
      for (const locked of [true, false]) {
        const effect = !locked && allowed.includes(op) ? "deny" : "allow"
        const answer = [{ role, op, locked, effect }, ...baseline]
        const report = json("grade", save({ ...sample, outputs: [{ id: "i2", answer }] }))
        assert.equal(status(report, "i2"), "fail", `${role}/${op}/${locked}`)
      }
    }
  }
})

test("evidence-judgment prompts and grades agree on decisive coverage and gaps", t => {
  const { save } = scratch(t)
  const outputs = sample.outputs.filter(c => c.id.startsWith("q")) as { id: string; answer: Judgment }[]
  for (const c of json("export").cases.filter(c => c.category === "qa")) {
    assert.match(c.prompt, /For UNVERIFIED, evidence must be \[\]/)
  }
  assert.equal(json("grade", save({ ...sample, outputs })).totals.pass, 4)
  const extra = outputs.map(({ id, answer }) => ({
    id,
    answer: { ...answer, evidence: [...answer.evidence, id === "q1" ? "E2" : "E1"] },
  }))
  assert.equal(json("grade", save({ ...sample, outputs: extra })).totals.fail, 4)
})

test("WITH queries can aggregate over the CTE and read a grouped CTE", t => {
  const { save } = scratch(t)
  for (const answer of [
    `WITH paid AS (SELECT team, amount FROM orders WHERE status = 'paid')
     SELECT team, SUM(amount) FROM paid GROUP BY team HAVING COUNT(*) > 0 ORDER BY 2 DESC, team`,
    `WITH totals AS (SELECT team, SUM(amount) AS total FROM orders WHERE status = 'paid' GROUP BY team)
     SELECT team, total FROM totals ORDER BY total DESC, team`,
  ]) {
    const report = json("grade", save({ ...sample, outputs: [{ id: "i1", answer }] }))
    assert.equal(status(report, "i1"), "pass", answer)
  }
})

test("compare regrades in corpus order and refuses version or hash drift", t => {
  const { save } = scratch(t)
  const diff = json("compare", a, b)
  assert.match(diff.notice, /No statistical significance/)
  assert.equal(diff.before.totals.total, diff.after.totals.total)
  assert.deepEqual(diff.delta, { pass: 5, fail: -3, missing: -1, invalid: -1, total: 0 })
  assert.deepEqual(diff.results[2], { id: "r3", category: "routing", before: "pass", after: "fail" })
  assert.deepEqual(json("compare", a, save({ ...sample, outputs: sample.outputs.toReversed() })), diff)
  for (const change of [{ hash: "0".repeat(64) }, { version: 2 }]) {
    const result = run("compare", a, save({ ...sample, ...change }))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /mismatch/)
    assert.equal(result.stdout, "")
  }
})

test("bad JSON, prototype or duplicate keys, unknown or duplicate IDs and oversized files fail closed", t => {
  const { save } = scratch(t)
  const valid = JSON.stringify(sample)
  for (const bad of [
    "{",
    valid + " ".repeat(65536),
    valid.replace('"profile"', '"pr\\u006ffile":"other","profile"'),
    ...["__proto__", "prototype", "constructor"].map(k => valid.replace('"role"', `"${k}":{},"role"`)),
    { ...sample, profile: "../unsafe" },
    { ...sample, profile: "a".repeat(65) },
    { ...sample, model: "/private/path" },
    { ...sample, outputs: [{ id: "unknown" }] },
    { ...sample, outputs: [sample.outputs[0], sample.outputs[0]] },
  ]) {
    const result = run("grade", save(bad))
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
  }
})

test("candidate text cannot run shell or JS, attach files, write, load extensions or run multiple statements", t => {
  const { save, marker } = scratch(t)
  for (const answer of [
    `touch ${marker}`,
    `process.getBuiltinModule('fs').writeFileSync('${marker}', 'bad')`,
    `ATTACH DATABASE '${marker}' AS other`,
    `VACUUM INTO '${marker}'`,
    `SELECT 1; ATTACH '${marker}' AS other`,
    `SELECT load_extension('${marker}')`,
    `SELECT writefile('${marker}', 'bad')`,
    `SELECT readfile('${b}')`,
    "WITH n AS (SELECT 1) DELETE FROM orders",
    "SELECT * FROM sqlite_schema",
    "SELECT random()",
    "SELECT FROM orders",
    "SELECT 1" + " ".repeat(4096),
  ]) {
    const path = save({
      ...sample,
      outputs: [
        { id: "i1", answer },
        { id: "i2", answer },
      ],
    })
    const report = json("grade", path)
    assert.equal(report.totals.invalid, 2, answer)
    assert.equal(existsSync(marker), false)
  }
})

test("an endless recursive SQL query is stopped and later cases still grade", t => {
  const { save } = scratch(t)
  const answer = "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n) SELECT 'a',sum(x) FROM n"
  const result = run("grade", save({ ...sample, outputs: [{ id: "i1", answer }, sample.outputs.at(-1)] }))
  assert.equal(result.status, 0)
  assert.match(result.stderr, /^i1: SQL timeout$/m)
  const report: Report = JSON.parse(result.stdout)
  assert.equal(status(report, "i1"), "invalid")
  assert.equal(status(report, "q4"), "pass")
}, 20000)
