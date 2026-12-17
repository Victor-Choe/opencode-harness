import { validLabel, type Sample } from "./metrics.js"
import type { UsageGroup } from "./usage.js"
import type { Task } from "./outcomes.js"

function duration(value: unknown) {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
}

export function isSample(value: unknown): value is Sample {
  if (!value || typeof value !== "object") return false
  const row = value as Partial<Sample>
  return ["execution", "step", "tool", "retry"].includes(row.kind ?? "")
    && ["ended", "failed", "interrupted", "scheduled"].includes(row.status ?? "")
    && typeof row.label === "string" && validLabel(row.label)
    && duration(row.ms) && duration(row.first)
}

function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0)
}

function average(values: number[]) {
  return values.length ? `${Math.round(sum(values) / values.length)}ms (${values.length}건)` : "—"
}

function times(rows: Sample[]) {
  return rows.flatMap(row => row.ms ?? [])
}

function failures(rows: Sample[]) {
  return rows.filter(row => row.status === "failed").length
}

function section(title: string, rows: Sample[]) {
  const ms = times(rows)
  const lines = [
    `${title} ${rows.length}건 · 실패 ${failures(rows)}`,
    `평균 ${average(ms)} · 최대 ${ms.length ? `${Math.max(...ms)}ms` : "—"}`,
  ]
  if (title === "단계") lines.push(`첫 토큰 평균 ${average(rows.flatMap(row => row.first ?? []))}`)

  const groups = new Map<string, Sample[]>()
  for (const row of rows) {
    if (!groups.has(row.label)) groups.set(row.label, [])
    groups.get(row.label)!.push(row)
  }
  const ranked = Array.from(groups, ([label, group]) => {
    const durations = times(group)
    return { label, group, total: sum(durations), timed: durations.length }
  })
    .sort((a, b) => b.total - a.total)
  for (const { label, group, total, timed } of ranked.slice(0, 3)) {
    lines.push(`  ${label} · ${group.length}건/실패 ${failures(group)} · ${timed ? `${total}ms` : "—"}`)
  }
  return lines
}

type Total = ReturnType<typeof emptyTotal>
function emptyTotal() {
  return {
    steps: 0, cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0,
    missingCost: 0, missingTokens: 0, liteToWorker: 0, workerToHard: 0, skips: 0,
  }
}

function add(total: Total, row: UsageGroup) {
  if (row.promotion === "worker") total.liteToWorker += row.count
  else if (row.promotion === "worker-hard") total.workerToHard += row.count
  else if (row.promotion === "skip_escalation") total.skips += row.count
  else {
    total.steps += row.count
    for (const key of ["cost", "input", "output", "reasoning", "cacheRead", "cacheWrite", "missingCost", "missingTokens"] as const)
      total[key] += row[key]
  }
}

function totals(groups: Map<string, Total>, key: string) {
  if (!groups.has(key)) groups.set(key, emptyTotal())
  return groups.get(key)!
}

function amount(t: Total) {
  const cost = t.steps === t.missingCost ? "—" : `$${Number(t.cost.toFixed(10))}${t.missingCost ? "*" : ""}`
  const tokens = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite
  const usage = t.steps === t.missingTokens ? "토큰 —" :
    `토큰 ${tokens}${t.missingTokens ? "*" : ""} (캐시 ${t.cacheRead}/${t.cacheWrite})`
  return `${cost} · ${usage}`
}

function usageReport(rows: UsageGroup[], promoted: Set<string>) {
  if (!rows.length) return []
  const all = emptyTotal()
  const agents = new Map<string, Total>()
  const models = new Map<string, Total>()
  const trees = new Map<string, Total>()
  const sessions = new Map<string, Total>()
  const partial = new Set<string>()
  const stages = new Map<string, Total>()
  for (const row of rows) {
    add(all, row)
    if (!row.observed) partial.add(row.root)
    add(totals(trees, row.root), row)
    add(totals(sessions, `${row.root}/${row.session}`), row)
    if (row.promotion) continue
    const [agent = "?", model = "?"] = row.label.split(" ")
    add(totals(agents, agent), row)
    add(totals(models, row.variant ? `${model}#${row.variant}` : model), row)
    if (promoted.has(row.session)) add(totals(stages, agent), row)
  }
  const ranked = (groups: Map<string, Total>) => Array.from(groups)
    .sort((a, b) => b[1].cost - a[1].cost)
    .map(([name, total]) => `${name} · ${amount(total)}`)
  const lines = [
    `사용량 · 트리 ${trees.size}개 / 세션 ${sessions.size}개 / 단계 ${all.steps}건`,
    `합계 ${amount(all)}`,
    ...(all.steps > all.missingTokens ? [
      `입력 ${all.input} · 출력 ${all.output} · 추론 ${all.reasoning}`,
      `캐시 읽기 ${all.cacheRead} · 쓰기 ${all.cacheWrite} (토큰 합계에 포함)`,
    ] : []),
    `에스컬레이션 lite → worker ${all.liteToWorker}건 · worker → hard ${all.workerToHard}건`,
    `단계 건너뛰기 lite → hard ${all.skips}건`,
  ]
  if (partial.size) lines.push(`루트 생성 미관측 ${partial.size}개 · 트리 일부만 집계될 수 있음`)
  if (all.missingTokens || all.missingCost)
    lines.push(`* 일부 합계 · 토큰 미보고 ${all.missingTokens}건 / 비용 미보고 ${all.missingCost}건`)
  if (promoted.size) {
    lines.push("승급 세션 단계별 비용·토큰")
    for (const agent of ["worker-lite", "worker", "worker-hard"])
      lines.push(`${agent} · ${amount(stages.get(agent) ?? emptyTotal())}`)
  }
  return [
    lines.join("\n"),
    ["에이전트별 · 캐시 읽기/쓰기", ...ranked(agents)].join("\n"),
    ["모델별 · 캐시 읽기/쓰기", ...ranked(models)].join("\n"),
    ["트리별 · 캐시 읽기/쓰기", ...Array.from(trees, ([root, t]) =>
      `${root.slice(0, 10)} · ${amount(t)} · 승급 ${t.liteToWorker}/${t.workerToHard}/${t.skips}`)].join("\n"),
    ["세션별 (루트/세션) · 캐시 읽기/쓰기", ...Array.from(sessions, ([id, t]) =>
      `${id.split("/").map(key => key.slice(0, 10)).join("/")} · ${amount(t)}`)].join("\n"),
  ]
}

function rate(n: number, d: number) {
  return `${d ? `${(100 * n / d).toFixed(1)}%` : "—"} (${n}/${d})`
}

function qualityReport(tasks: Task[], promoted: Set<string>) {
  const first = tasks.filter(task => !task.previous)
  if (!first.length) return []
  const metrics = (items: Task[]) => {
    const labeled = items.filter(t => t.final)
    const successes = labeled.filter(t => t.final === "success")
    const success = successes.length
    const failed = labeled.filter(t => t.final === "failed").length
    const clean = successes.filter(t => !t.reworks && !t.failed && !t.rejected && !promoted.has(t.session))
    return {
      coverage: rate(labeled.length, items.length),
      success: rate(success, success + failed),
      firstPass: rate(clean.length, success + failed),
      rework: rate(labeled.filter(t => t.reworks > 0).length, labeled.length),
      rejection: rate(sum(items.map(t => t.rejected)), sum(items.map(t => t.reviews))),
      blocked: labeled.length - success - failed, unknown: items.length - labeled.length,
    }
  }
  const quality = (name: string, m: ReturnType<typeof metrics>) =>
    `${name} · 수집 ${m.coverage} · 성공 ${m.success} · 재작업 ${m.rework} · 반려 ${m.rejection}`
  const groups = (title: string, key: (t: Task) => string, format = quality) => {
    const grouped = new Map<string, Task[]>()
    for (const task of first) {
      const id = key(task)
      if (!grouped.has(id)) grouped.set(id, [])
      grouped.get(id)!.push(task)
    }
    return [title, ...Array.from(grouped, ([name, items]) => format(name, metrics(items)))].join("\n")
  }
  const m = metrics(first)
  return [
    [
      `작업 품질 · 최초 담당 기준 ${first.length}건`,
      `라벨 수집률 ${m.coverage} · 미판정 ${m.unknown} · 차단 ${m.blocked}`,
      `성공률 ${m.success} · 재작업률 ${m.rework}`,
      `리뷰 반려율 ${m.rejection} · 판정 보류 ${sum(first.map(t => t.inconclusive))}`,
      `QA 통과 ${sum(first.map(t => t.verified))} · 실패 ${sum(first.map(t => t.failed))} · 미검증 ${sum(first.map(t => t.unverified))}`,
    ].join("\n"),
    groups("품질 · 에이전트별", t => t.label.split(" ")[0]!),
    groups("품질 · 모델별", t => `${t.label.split(" ")[1]}${t.variant ? `#${t.variant}` : ""}`),
    groups("품질 · 프로필별 · 기록된 라벨·승급 기준 (누락 시 첫 시도 성공률 과대평가 가능)",
      t => typeof t.profile === "string" && /^p1-[a-f0-9]{12}$/.test(t.profile) ? t.profile : "unknown",
      (name, m) => `${name} · 차단 ${m.blocked} · 미판정 ${m.unknown}\n  첫 시도 성공 ${m.firstPass} · 최종 성공 ${m.success}`),
  ]
}

export function report(rows: Sample[], usage: UsageGroup[] = [], tasks: Task[] = []) {
  const executions = rows.filter(row => row.kind === "execution")
  const recent = [
    `최근 기록 ${rows.length}건 · 작업 성공 여부와 무관`,
    `실행 종료 ${executions.length}건 · 실패 ${failures(executions)} · 중단 ${executions.filter(row => row.status === "interrupted").length}`,
    `재시도 예약 ${rows.filter(row => row.kind === "retry").length}건`,
    "누적 시간 상위 3개 (단계와 도구 시간 중복 가능)",
    ...section("단계", rows.filter(row => row.kind === "step")),
    ...section("도구", rows.filter(row => row.kind === "tool")),
  ].join("\n")
  const promoted = new Set(usage.filter(row => row.promotion).map(row => row.session))
  for (const task of tasks) if (task.previous) promoted.add(task.previous)
  return [...qualityReport(tasks, promoted), ...usageReport(usage, promoted), recent].join("\n\n")
}
