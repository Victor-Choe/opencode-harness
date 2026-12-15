import type { DatabaseSync } from "node:sqlite"
import { hash, promotion, validLabel, validVariant, type Observation } from "./metrics.js"

const allowed = new Map([
  ["lead", ["success", "failed", "blocked", "rework", "escalated"]],
  ["orchestrator", ["rework", "escalated"]],
  ["reviewer", ["pass", "changes_required", "inconclusive"]],
  ["qa", ["verified", "failed", "unverified"]],
])
const sessionPattern = /^ses_[A-Za-z0-9_-]{1,128}$/
export const outcomeInput = {
  type: "object",
  properties: {
    task_id: { type: "string", pattern: sessionPattern.source, description: "Original worker sessionID, not a human TASK number." },
    status: { type: "string", enum: [...new Set(Array.from(allowed.values()).flat())] },
    round: { type: "integer", minimum: 1, maximum: 999, description: "QA/review/rework round, starting at 1." },
    next_session_id: { type: "string", pattern: sessionPattern.source, description: "New worker sessionID for escalated only." },
  },
  required: ["task_id", "status"],
  additionalProperties: false,
}

// Never trust a caller-supplied identity, model, metric, message or timestamp.
export function parseOutcome(input: unknown, role: string, sessionID: string) {
  if (!input || typeof input !== "object" || Object.keys(input).some(k => !Object.hasOwn(outcomeInput.properties, k))) return
  const { task_id, status, round = 1, next_session_id } = input as Record<string, unknown>
  const validID = (id: unknown): id is string => typeof id === "string" && sessionPattern.test(id)
  if (!validID(task_id) || typeof status !== "string" || !allowed.get(role)?.includes(status)
    || typeof round !== "number" || !Number.isInteger(round) || round < 1 || round > 999) return
  if (status === "escalated" ? !validID(next_session_id) : next_session_id !== undefined) return
  const kind = status === "escalated" || status === "rework" ? status : role
  if ((kind === "lead" || kind === "escalated") && round !== 1) return
  return {
    task: hash(task_id), actor: hash(sessionID), role, status, kind, round,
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
`

type Owner = {
  session: string; parent: string | null; grandparent: string | null
  previous: string | null; label: string; last_agent: string; started: number
}
export type Task = {
  session: string; previous: string | null; label: string; variant: string
  final: string | null; reworks: number; reviews: number; rejected: number; inconclusive: number
  verified: number; failed: number; unverified: number
}

export function outcomeHistory(db: DatabaseSync) {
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
  const successor = db.prepare("SELECT session FROM task_owners WHERE scope=? AND previous=?")
  const link = db.prepare("UPDATE task_owners SET previous=? WHERE scope=? AND session=?")
  const marked = db.prepare("SELECT 1 FROM task_marks WHERE scope=? AND task=?")
  const put = db.prepare(`
    INSERT OR IGNORE INTO task_marks(scope,task,kind,round,actor,role,status) VALUES (?,?,?,?,?,?,?)
  `)
  const existing = db.prepare("SELECT status FROM task_marks WHERE scope=? AND task=? AND kind=? AND round=?")
  const list = db.prepare(`
    SELECT o.session, o.previous, o.label, o.variant,
      max(CASE WHEN m.kind='lead' THEN m.status END) AS final,
      count(*) FILTER (WHERE m.kind='rework') AS reworks,
      count(*) FILTER (WHERE m.status IN ('pass','changes_required')) AS reviews,
      count(*) FILTER (WHERE m.status='changes_required') AS rejected,
      count(*) FILTER (WHERE m.status='inconclusive') AS inconclusive,
      count(*) FILTER (WHERE m.status='verified') AS verified,
      count(*) FILTER (WHERE m.kind='qa' AND m.status='failed') AS failed,
      count(*) FILTER (WHERE m.status='unverified') AS unverified
    FROM task_owners o LEFT JOIN task_marks m ON o.scope=m.scope AND o.session=m.task
    WHERE o.scope=? GROUP BY o.session
  `)
  return {
    observe(scope: string, at: number, row: Extract<Observation, { kind: "owner" }>) {
      observe.run(scope, row.session, row.label, row.variant, at, at, row.label.split(" ")[0]!)
    },
    record(scope: string, mark: Outcome, promote: (next: string, to: NonNullable<ReturnType<typeof promotion>>) => void) {
      const { task, actor, role, kind, round, status, next } = mark
      const work = owner.get(scope, task) as Owner | undefined
      if (!work?.parent || work.previous) return false
      // Only the assigning parent may link sibling sessions or report rework.
      // A lead can finalize its own children and the orchestrator's children.
      if (kind === "escalated" || kind === "rework") {
        if (actor !== work.parent) return false
      } else {
        const controller = role === "lead" ? actor : parent.get(scope, actor)?.parent
        if (!controller || (controller !== work.parent && controller !== work.grandparent)) return false
      }
      if (next) {
        const target = owner.get(scope, next) as Owner | undefined
        if (!target || target.parent !== work.parent || marked.get(scope, next)) return false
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
        const to = promotion(source.last_agent, target.label.split(" ")[0]!)
        if (!to || target.previous || next === task || successor.get(scope, next)
          || target.started < source.started || existing.get(scope, task, "lead", 1)) return false
        link.run(source.session, scope, next)
        promote(next, to)
        return true
      }
      put.run(scope, task, kind, round, actor, role, status)
      return existing.get(scope, task, kind, round)?.status === status
    },
    read(scope: string) {
      return (list.all(scope) as Task[]).filter(row => typeof row.label === "string" && validLabel(row.label)
        && typeof row.variant === "string" && validVariant(row.variant))
    },
  }
}
