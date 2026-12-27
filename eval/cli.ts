import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { actions, type Case, cases, operations, roles, type Rule, verdicts, version } from "./corpus.ts"

// Changes to setup, authorization, timeouts or scoring also invalidate old results.
const graders = ["./cli.ts", "./sql.ts"].map(path =>
  readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n"),
)
const hash = createHash("sha256").update(JSON.stringify({ version, cases, graders })).digest("hex")
const notice = "Synthetic tasks; samples do not measure live model performance. No statistical significance claimed."
const limit = 64 * 1024
const fields = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key))

function read(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit) throw new Error()
    const buffer = Buffer.alloc(limit + 1)
    let size = 0
    while (size <= limit) {
      const n = readSync(fd, buffer, size, buffer.length - size, null)
      if (!n) break
      size += n
    }
    if (size > limit) throw new Error()
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size))
    const data = JSON.parse(text)
    // JSON.parse keeps the last repeated key. Check even escaped keys before using data.
    const stack: Set<string>[] = []
    for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"(?:\s*:)?|[{}]/g)) {
      if (token === "{") stack.push(new Set())
      else if (token === "}") stack.pop()
      else if (token.endsWith(":")) {
        const key: string = JSON.parse(token.slice(0, -1))
        const keys = stack.at(-1)
        if (!keys || keys.has(key) || ["__proto__", "constructor", "prototype"].includes(key)) throw new Error()
        keys.add(key)
      }
    }
    return data
  } finally {
    closeSync(fd)
  }
}

function load(path: string) {
  const data = read(path)
  if (!fields(data, ["version", "hash", "profile", "model", "config", "outputs"])) throw new Error()
  const { profile, model, config, outputs } = data
  if (typeof profile !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile)) throw new Error()
  const label = (value: unknown): value is string | undefined =>
    value === undefined || (typeof value === "string" && /^[\w][\w./#-]{0,127}$/.test(value))
  if (!label(model) || !label(config)) throw new Error()
  if (!Array.isArray(outputs) || outputs.length > cases.length) throw new Error()
  const answers = new Map<string, unknown>()
  for (const item of outputs) {
    if (
      !fields(item, ["id", "answer"]) ||
      typeof item.id !== "string" ||
      !cases.some(c => c.id === item.id) ||
      answers.has(item.id)
    )
      throw new Error()
    answers.set(item.id, item.answer)
  }
  return { version: data.version, hash: data.hash, labels: { profile, model, config }, answers }
}

const score = (correct: boolean) => (correct ? "pass" : "fail")
const includes = (values: readonly string[], value: unknown) => typeof value === "string" && values.includes(value)

function grade(item: Case, answer: unknown): "pass" | "fail" | "invalid" {
  if (item.category === "routing") {
    return includes(actions, answer) ? score(answer === item.expected) : "invalid"
  }
  if (item.category === "qa") {
    if (
      !fields(answer, ["verdict", "evidence"]) ||
      !includes(verdicts, answer.verdict) ||
      !Array.isArray(answer.evidence) ||
      !answer.evidence.every(e => typeof e === "string" && /^E\d+$/.test(e))
    )
      return "invalid"
    const { evidence } = answer
    return score(
      answer.verdict === item.expected.verdict &&
        evidence.length === item.expected.evidence.length &&
        item.expected.evidence.every(id => evidence.includes(id)),
    )
  }
  if (item.id === "i1") {
    if (typeof answer !== "string" || Buffer.byteLength(answer) > 4096) return "invalid"
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./sql.ts", import.meta.url))], {
      input: answer,
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
      maxBuffer: 1024,
      env: {},
    })
    if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT" && result.signal === "SIGKILL")
      console.error("i1: SQL timeout")
    if (result.error || result.status !== 0 || (result.stdout !== "pass" && result.stdout !== "fail")) return "invalid"
    return result.stdout
  }
  if (
    !Array.isArray(answer) ||
    answer.length > 12 ||
    !answer.every(
      (rule: unknown): rule is Rule =>
        fields(rule, ["role", "op", "locked", "effect"]) &&
        includes(["allow", "deny"], rule.effect) &&
        (rule.role === undefined || includes(roles, rule.role)) &&
        (rule.op === undefined || includes(operations, rule.op)) &&
        (rule.locked === undefined || typeof rule.locked === "boolean"),
    )
  )
    return "invalid"
  return score(
    item.fixtures.every(input => {
      const match = answer.find(rule =>
        (["role", "op", "locked"] as const).every(k => rule[k] === undefined || rule[k] === input[k]),
      )
      return (match?.effect ?? "deny") === input.effect
    }),
  )
}

function report({ labels, answers }: ReturnType<typeof load>) {
  const totals = { pass: 0, fail: 0, missing: 0, invalid: 0, total: cases.length }
  const results = cases.map(item => {
    const status: ReturnType<typeof grade> | "missing" = answers.has(item.id)
      ? grade(item, answers.get(item.id))
      : "missing"
    totals[status]++
    return { id: item.id, category: item.category, status } as const
  })
  return { ...labels, totals, results }
}

export type Report = ReturnType<typeof report>

function main(command?: string, ...paths: string[]) {
  const base = { version, hash, notice }
  if (command === "export" && paths.length === 0) {
    return { ...base, cases: cases.map(({ id, category, prompt }) => ({ id, category, prompt })) }
  }
  if (!((command === "grade" && paths.length === 1) || (command === "compare" && paths.length === 2))) {
    return error("Usage: eval export | grade FILE | compare BEFORE AFTER")
  }
  const inputs = paths.map(load)
  if (inputs.some(data => data.version !== version || data.hash !== hash)) return error("Corpus version/hash mismatch")
  const reports = inputs.map(report)
  console.error(notice)
  for (const { profile, totals: t } of reports) {
    console.error(`${profile}: ${t.pass}/${t.total} pass, ${t.fail} fail, ${t.missing} missing, ${t.invalid} invalid`)
  }
  if (command === "grade") return { ...base, ...reports[0] }
  const { results, ...before } = reports[0]!
  const { results: other, ...after } = reports[1]!
  const delta = { ...before.totals }
  for (const key of Object.keys(delta) as (keyof typeof delta)[]) delta[key] = after.totals[key] - before.totals[key]
  console.error(`Pass delta (after - before): ${delta.pass}`)
  return {
    ...base,
    before,
    after,
    delta,
    results: results.map(({ id, category, status }, i) => ({ id, category, before: status, after: other[i]!.status })),
  }
}

function error(message: string) {
  console.error(message)
  process.exitCode = 1
}

try {
  const output = main(...process.argv.slice(2))
  if (output) console.log(JSON.stringify(output, null, 2))
} catch {
  error("Invalid result file (max 64 KiB). Check JSON, profile, labels and unique case IDs.")
}
