import type { DatabaseSync } from "node:sqlite"
import { lessonIDs, review, validLesson } from "./lessons.js"
import { buildID } from "./profile.js"
import { hash, promotion, validLabel, validVariant, type Observation } from "./metrics.js"

const allowed = new Map([
  ["lead", ["success", "failed", "blocked", "rework", "escalated"]],
  ["solo", ["success", "failed", "blocked"]],
  ["orchestrator", ["rework", "escalated"]],
  ["reviewer", ["pass", "changes_required", "inconclusive"]],
  ["qa", ["verified", "failed", "unverified"]],
])
const sessionPattern = /^ses_[A-Za-z0-9_-]{1,128}$/
export const validID = (id: unknown): id is string => typeof id === "string" && sessionPattern.test(id)
export const causes = {
  implementation: "구현", verification: "검증", requirements: "요구사항", permission: "권한",
  environment: "환경·의존성", provider: "모델·서비스", context: "컨텍스트·단계 한도",
}
export const reasonInput = {
  type: "string", enum: Object.keys(causes), description: "Optional confirmed cause for failed/blocked only. Omit if unknown.",
}
export function validReason(status: string, reason: unknown): reason is string | undefined {
  return reason === undefined || (status === "failed" || status === "blocked")
    && typeof reason === "string" && Object.hasOwn(causes, reason)
}
export const outcomeInput = {
  type: "object",
  properties: {
    task_id: { type: "string", pattern: sessionPattern.source, description: "Original worker sessionID, not a human TASK number." },
    status: { type: "string", enum: [...new Set(["lead", "orchestrator", "reviewer"].flatMap(role => allowed.get(role)!))] },
    reason: reasonInput,
    lesson: { type: "string", enum: lessonIDs, description: "Reviewer changes_required finding only." },
    round: { type: "integer", minimum: 1, maximum: 999, description: "Review/rework round, starting at 1." },
    next_session_id: { type: "string", pattern: sessionPattern.source, description: "New worker sessionID for escalated only." },
  },
  required: ["task_id", "status"],
  additionalProperties: false,
}

// Never trust a caller-supplied identity, model, metric, message or timestamp.
export function parseOutcome(input: unknown, role: string, sessionID: string, messageID: string) {
  if (!input || typeof input !== "object" || Object.keys(input).some(k => !Object.hasOwn(outcomeInput.properties, k))) return
  const { task_id, status, reason, round, next_session_id, lesson } = input as Record<string, unknown>
  if (lesson !== undefined && (role !== "reviewer" || status !== "changes_required" || !validLesson(lesson))) return
  if (!validID(task_id) || typeof status !== "string" || !allowed.get(role)?.includes(status)
    || (round !== undefined && (typeof round !== "number" || !Number.isInteger(round) || round < 1 || round > 999))) return
  if (status === "escalated" ? !validID(next_session_id) : next_session_id !== undefined) return
  // Share the existing single final slot across primary-agent switches.
  const kind = status === "escalated" || status === "rework" ? status : role === "solo" ? "lead" : role
  if (!validReason(status, reason) || (reason !== undefined && kind !== "lead")) return
  const single = kind === "lead" || kind === "escalated"
  if (single && round !== undefined && round !== 1) return
  return {
    task: hash(task_id), actor: hash(sessionID), role, status, reason, lesson, kind, round: single ? 1 : round,
    // Calls in one assistant step share messageID; a resumed check gets a fresh one.
    run: !single && typeof messageID === "string" && messageID ? hash(sessionID, messageID) : undefined,
    next: validID(next_session_id) ? hash(next_session_id) : undefined,
  }
}
export type Outcome = NonNullable<ReturnType<typeof parseOutcome>>

export const outcomeSchema = `
  CREATE TABLE IF NOT EXISTS task_owners (
    scope TEXT NOT NULL, session TEXT NOT NULL, label TEXT NOT NULL, variant TEXT NOT NULL,
    started INTEGER NOT NULL, latest INTEGER NOT NULL, last_agent TEXT NOT NULL, previous TEXT,
    PRIMARY KEY(scope, session), UNIQUE(scope, previous),
    FOREIGN KEY(scope, session) REFERENCES usage_sessions(scope, session) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS task_marks (
    scope TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL, round INTEGER NOT NULL,
    actor TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL,
    PRIMARY KEY(scope, task, kind, round),
    FOREIGN KEY(scope, task) REFERENCES task_owners(scope, session) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS task_runs (
    scope TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL, run TEXT NOT NULL, round INTEGER NOT NULL,
    PRIMARY KEY(scope, task, kind, run),
    FOREIGN KEY(scope, task, kind, round) REFERENCES task_marks(scope, task, kind, round) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS failure_causes (
    scope TEXT NOT NULL, session TEXT NOT NULL, run TEXT NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY(scope,session,run),
    FOREIGN KEY(scope,session) REFERENCES usage_sessions(scope,session) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS task_profiles (
    scope TEXT NOT NULL, session TEXT NOT NULL, profile TEXT NOT NULL,
    PRIMARY KEY(scope, session),
    FOREIGN KEY(scope, session) REFERENCES task_owners(scope, session) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS task_builds (
    scope TEXT NOT NULL, session TEXT NOT NULL, build TEXT NOT NULL,
    PRIMARY KEY(scope,session),
    FOREIGN KEY(scope,session) REFERENCES task_owners(scope,session) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS pending_escalations (
    scope TEXT NOT NULL, task TEXT NOT NULL, target TEXT NOT NULL, actor TEXT NOT NULL,
    PRIMARY KEY(scope, task), UNIQUE(scope, target),
    FOREIGN KEY(scope, task) REFERENCES task_owners(scope, session) ON DELETE CASCADE,
    FOREIGN KEY(scope, target) REFERENCES usage_sessions(scope, session) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS non_worker_starts (
    scope TEXT NOT NULL, session TEXT NOT NULL,
    PRIMARY KEY(scope, session),
    FOREIGN KEY(scope, session) REFERENCES usage_sessions(scope, session) ON DELETE CASCADE
  ) WITHOUT ROWID;
`

type Owner = {
  session: string; parent: string | null; grandparent: string | null
  previous: string | null; label: string; last_agent: string; started: number
}
export type Task = {
  session: string; previous: string | null; label: string; variant: string; profile: string | null; build: string | null
  final: string | null; reason: string | null; reworks: number; reviews: number; rejected: number; inconclusive: number
  verified: number; failed: number; unverified: number
}

type Promote = (scope: string, session: string, to: NonNullable<ReturnType<typeof promotion>>, at?: number) => void

export function outcomeHistory(db: DatabaseSync, promote: Promote, degraded: () => void) {
  const observe = db.prepare(`
    INSERT INTO task_owners(scope,session,label,variant,started,latest,last_agent) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(scope,session) DO UPDATE SET
      label = CASE WHEN excluded.started < started THEN excluded.label ELSE label END,
      variant = CASE WHEN excluded.started < started THEN excluded.variant ELSE variant END,
      started = min(started,excluded.started),
      last_agent = CASE WHEN excluded.latest >= latest THEN excluded.last_agent ELSE last_agent END,
      latest = max(latest,excluded.latest)
    WHERE excluded.started < started OR excluded.latest > latest
  `)
  const owner = db.prepare(`
    SELECT o.*, s.parent, p.parent AS grandparent FROM task_owners o
    JOIN usage_sessions s ON s.scope=o.scope AND s.session=o.session
    LEFT JOIN usage_sessions p ON p.scope=s.scope AND p.session=s.parent
    WHERE o.scope=? AND o.session=?
  `)
  const parent = db.prepare("SELECT parent FROM usage_sessions WHERE scope=? AND session=?")
  // A second subscriber can prune this tree or extend its time range
  // while the registry is being read. Never resurrect an expired owner.
  const profile = db.prepare(`
    INSERT OR IGNORE INTO task_profiles(scope,session,profile)
    SELECT scope,session,? FROM task_owners WHERE scope=? AND session=? AND ? BETWEEN started AND latest
  `)
  const successor = db.prepare("SELECT session FROM task_owners WHERE scope=? AND previous=?")
  const link = db.prepare("UPDATE task_owners SET previous=? WHERE scope=? AND session=?")
  const pending = db.prepare("SELECT target,actor FROM pending_escalations WHERE scope=? AND task=?")
  const hold = db.prepare("INSERT OR IGNORE INTO pending_escalations(scope,task,target,actor) VALUES (?,?,?,?)")
  const move = db.prepare("UPDATE OR IGNORE pending_escalations SET target=?,actor=? WHERE scope=? AND task=?")
  const take = db.prepare("DELETE FROM pending_escalations WHERE scope=? AND target=? RETURNING task,actor")
  // A non-worker start has no usage event yet. Remember it across subscribers
  // and reloads without creating or touching the session or disqualifying an existing owner.
  const note = db.prepare(`
    INSERT OR IGNORE INTO non_worker_starts(scope,session)
    SELECT s.scope,s.session FROM usage_sessions s LEFT JOIN task_owners o USING(scope,session)
    WHERE s.scope=? AND s.session=? AND s.parent IS NOT NULL AND o.session IS NULL
  `)
  const nonWorker = db.prepare("SELECT 1 FROM non_worker_starts WHERE scope=? AND session=?")
  // Older databases only have paired step labels. A missing start ("?") is not evidence of a role.
  const labeled = db.prepare(`
    SELECT 1 FROM usage_events WHERE scope=? AND session=? AND promotion='' AND label NOT IN ('','?') LIMIT 1
  `)
  const marked = db.prepare("SELECT 1 FROM task_marks WHERE scope=? AND task=?")
  const put = db.prepare(`
    INSERT OR IGNORE INTO task_marks(scope,task,kind,round,actor,role,status) VALUES (?,?,?,?,?,?,?)
  `)
  const existing = db.prepare("SELECT status FROM task_marks WHERE scope=? AND task=? AND kind=? AND round=?")
  const correction = db.prepare("INSERT INTO rework_times(scope,task,kind,round,created) VALUES (?,?,'rework',?,?)")
  // A worker has one final per session. Direct Solo tasks use nonempty run IDs.
  const cause = db.prepare("INSERT INTO failure_causes(scope,session,run,reason) VALUES (?,?,'',?)")
  const assigned = db.prepare("SELECT round FROM task_runs WHERE scope=? AND task=? AND kind=? AND run=?")
  const allocate = db.prepare("SELECT coalesce(max(round),0)+1 AS n FROM task_marks WHERE scope=? AND task=? AND kind=?")
  const remember = db.prepare("INSERT OR IGNORE INTO task_runs(scope,task,kind,run,round) VALUES (?,?,?,?,?)")
  const list = db.prepare(`
    SELECT o.session, o.previous, o.label, o.variant, p.profile, b.build, f.reason,
      max(CASE WHEN m.kind='lead' THEN m.status END) AS final,
      count(*) FILTER (WHERE m.kind='rework') AS reworks,
      count(*) FILTER (WHERE m.status IN ('pass','changes_required')) AS reviews,
      count(*) FILTER (WHERE m.status='changes_required') AS rejected,
      count(*) FILTER (WHERE m.status='inconclusive') AS inconclusive,
      count(*) FILTER (WHERE m.status='verified') AS verified,
      count(*) FILTER (WHERE m.kind='qa' AND m.status='failed') AS failed,
      count(*) FILTER (WHERE m.status='unverified') AS unverified
    FROM task_owners o LEFT JOIN task_marks m ON o.scope=m.scope AND o.session=m.task
    LEFT JOIN task_profiles p ON o.scope=p.scope AND o.session=p.session
    LEFT JOIN task_builds b ON o.scope=b.scope AND o.session=b.session
    LEFT JOIN failure_causes f ON o.scope=f.scope AND o.session=f.session AND f.run=''
    WHERE o.scope=? GROUP BY o.session
  `)

  function escalate(scope: string, task: string, actor: string, next: string, resolvedAt?: number) {
    const work = owner.get(scope, task) as Owner | undefined
    if (!work || work.previous || actor !== work.parent || next === task) return false
    const target = owner.get(scope, next) as Owner | undefined
    if ((target ?? parent.get(scope, next))?.parent !== actor || marked.get(scope, next)) return false
    if (nonWorker.get(scope, next) || (!target && labeled.get(scope, next))) return false
    let source = work
    // A fresh-session handoff must extend the current chain, never merge
    // unrelated trees or count an in-place switch twice.
    for (let hop = 0; hop < 2; hop++) {
      const child = successor.get(scope, source.session)?.session
      if (!child) break
      if (child === next) return true
      if (hop === 1) return false
      source = owner.get(scope, String(child)) as Owner
    }
    const held = pending.get(scope, task) as { target: string; actor: string } | undefined
    if (held?.target === next) return held.actor === actor
    if (held && owner.get(scope, held.target)) return false
    if (target?.previous || successor.get(scope, next) || pending.get(scope, next)) return false
    // Test the final at call time, not again when a previously accepted hop resolves.
    if (resolvedAt === undefined && existing.get(scope, task, "lead", 1)) return false
    if (!target) {
      if (source.last_agent === "worker-hard") return false
      // A target reserved by another task must leave both reservations intact.
      return (held ? move.run(next, actor, scope, task) : hold.run(scope, task, next, actor)).changes === 1
    }
    const to = promotion(source.last_agent, target.label.split(" ")[0]!)
    if (!to || target.started < source.started) return false
    if (held) take.all(scope, held.target)
    link.run(source.session, scope, next)
    promote(scope, next, to, resolvedAt)
    return true
  }

  return {
    nonWorker(scope: string, session: string) {
      if (note.run(scope, session).changes) take.all(scope, session)
    },
    observe(scope: string, at: number, row: Extract<Observation, { kind: "owner" }>) {
      // First observed, not lowest event timestamp. A late step may correct
      // the label but cannot recreate a historical configuration.
      const first = !owner.get(scope, row.session)
      observe.run(scope, row.session, row.label, row.variant, at, at, row.label.split(" ")[0]!)
      if (first) {
        try {
          db.prepare("INSERT INTO task_builds(scope,session,build) VALUES (?,?,?)").run(scope, row.session, buildID)
        } catch { degraded() }
        // Consume even an invalid reservation, atomically with the first owner.
        const [held] = take.all(scope, row.session) as { task: string; actor: string }[]
        if (held) escalate(scope, held.task, held.actor, row.session, at)
      }
      return first
    },
    profile(scope: string, session: string, at: number, id: string) {
      profile.run(id, scope, session, at)
    },
    record(scope: string, mark: Outcome, onFinal: () => void) {
      const { task, actor, role, kind, run, status, next } = mark
      if (next) return escalate(scope, task, actor, next) ? undefined : "invalid escalation"
      const work = owner.get(scope, task) as Owner | undefined
      if (!work?.parent || work.previous) return "unknown or non-original task"
      // Only the assigning parent may report rework.
      // Either primary can finalize delegated worker tasks.
      if (kind === "rework") {
        if (actor !== work.parent) return "wrong parent"
      } else {
        const controller = kind === "lead" ? actor : parent.get(scope, actor)?.parent
        if (!controller || (controller !== work.parent && controller !== work.grandparent)) return "wrong parent"
      }
      // BEGIN IMMEDIATE in history.record serializes the lookup and both inserts.
      // Explicit rounds bypass allocation, including multiple rounds in one message.
      let round = mark.round
      if (round === undefined) {
        if (!run) return "missing message ID"
        round = Number(assigned.get(scope, task, kind, run)?.round ?? allocate.get(scope, task, kind)!.n)
      }
      const added = put.run(scope, task, kind, round, actor, role, status).changes
      if (added && kind === "rework") correction.run(scope, task, round, Date.now())
      if (added && mark.reason) cause.run(scope, task, mark.reason)
      if (added && run) remember.run(scope, task, kind, run, round)
      if (added && kind === "reviewer") {
        try { review(db, scope, task, round, status, mark.lesson) } catch { degraded() }
      }
      if (!added && existing.get(scope, task, kind, round)?.status !== status) return "round already labeled"
      if (added && kind === "lead") onFinal()
    },
    read(scope: string) {
      return (list.all(scope) as Task[]).filter(row => typeof row.label === "string" && validLabel(row.label)
        && typeof row.variant === "string" && validVariant(row.variant))
    },
  }
}
