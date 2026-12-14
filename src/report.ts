import { validLabel, type Sample } from "./metrics.js"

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

export function report(rows: Sample[]) {
  const executions = rows.filter(row => row.kind === "execution")
  return [
    `최근 기록 ${rows.length}건 · 작업 성공 여부와 무관`,
    `실행 종료 ${executions.length}건 · 실패 ${failures(executions)} · 중단 ${executions.filter(row => row.status === "interrupted").length}`,
    `재시도 예약 ${rows.filter(row => row.kind === "retry").length}건`,
    "누적 시간 상위 3개 (단계와 도구 시간 중복 가능)",
    ...section("단계", rows.filter(row => row.kind === "step")),
    ...section("도구", rows.filter(row => row.kind === "tool")),
  ].join("\n")
}
