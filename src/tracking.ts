import type { DatabaseSync } from "node:sqlite"
import { hash } from "./metrics.js"
import { reasonInput, validReason } from "./outcomes.js"

// Additive side tables: older hosts can keep writing without inventing timestamps
// for old events. All retention is inherited from the existing session tree.
export const trackingSchema = `
  CREATE TABLE IF NOT EXISTS compactions (
    scope TEXT NOT NULL, event TEXT NOT NULL, session TEXT NOT NULL, prior INTEGER, subsequent INTEGER,
    PRIMARY KEY(scope,event),
    FOREIGN KEY(scope,session) REFERENCES usage_sessions(scope,session) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS step_times (
    scope TEXT NOT NULL, event TEXT NOT NULL, started INTEGER, ended INTEGER NOT NULL,
    PRIMARY KEY(scope,event),
    FOREIGN KEY(scope,event) REFERENCES usage_events(scope,event) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS rework_times (
    scope TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind='rework'),
    round INTEGER NOT NULL, created INTEGER NOT NULL,
    PRIMARY KEY(scope,task,kind,round),
    FOREIGN KEY(scope,task,kind,round) REFERENCES task_marks(scope,task,kind,round) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS solo_tasks (
    scope TEXT NOT NULL, session TEXT NOT NULL, run TEXT NOT NULL, started INTEGER NOT NULL,
    ended INTEGER, final TEXT, passed INTEGER, rejected INTEGER, inconclusive INTEGER,
    PRIMARY KEY(scope,session,run), UNIQUE(scope,session,started),
    FOREIGN KEY(scope,session) REFERENCES usage_sessions(scope,session) ON DELETE CASCADE
  ) WITHOUT ROWID;
`

const actions = ["start", "success", "failed", "blocked"]
const verdicts = ["pass", "changes_required", "inconclusive"]
const runPattern = /^[a-f0-9]{16}$/
export const soloInput = {
  type: "object", required: ["action"], additionalProperties: false,
  properties: {
    action: { type: "string", enum: actions },
    reason: reasonInput,
    run: { type: "string", pattern: runPattern.source, description: "Run returned by start, required for final only." },
    reviews: { type: "array", maxItems: 100, items: { type: "string", enum: verdicts },
      description: "Direct reviewer verdicts, one per round. Omit if unknown; [] if none." },
  },
}

export function parseSolo(input: unknown, agent: string, sessionID: string, messageID: string) {
  if (agent !== "solo" || !sessionID || !messageID || !input || typeof input !== "object"
    || Object.keys(input).some(k => !Object.hasOwn(soloInput.properties, k))) return
  const { action, run, reviews, reason } = input as Record<string, unknown>
  if (typeof action !== "string" || !actions.includes(action) || !validReason(action, reason)) return
  const session = hash(sessionID)
  if (action === "start") {
    if (run !== undefined || reviews !== undefined) return
    return { session, action, run: hash(sessionID, messageID).slice(0, 16), passed: null, rejected: null, inconclusive: null }
  }
  if (typeof run !== "string" || !runPattern.test(run)) return
  if (reviews !== undefined && (!Array.isArray(reviews) || reviews.length > 100
    || !reviews.every(x => typeof x === "string" && verdicts.includes(x)))) return
  const count = (status: string) => reviews?.filter(x => x === status).length ?? null
  return { session, action, run, reason, passed: count("pass"), rejected: count("changes_required"), inconclusive: count("inconclusive") }
}

export type SoloMark = NonNullable<ReturnType<typeof parseSolo>>
export type SoloTask = {
  run: string; final: string | null; reason: string | null; passed: number | null; rejected: number | null; inconclusive: number | null
  ms: number | null; solo: number; scout: number; scouts: number; missing: number; steps: number
}
export type WorkerTime = {
  task: string; span: number; ms: number; steps: number; timed: number
  reworks: number; tokens: number | null; totalTokens: number | null
}
export type Tracking = { solo: SoloTask[]; workers: WorkerTime[]
  compactions?: { count: number; paired: number; prior: number | null; subsequent: number | null } }

export function trackingHistory(db: DatabaseSync) {
  const compact = db.prepare(`INSERT OR IGNORE INTO compactions(scope,event,session)
    SELECT scope,?,session FROM usage_sessions WHERE scope=? AND session=?`)
  const pair = db.prepare(`UPDATE compactions SET prior=?,subsequent=?
    WHERE scope=? AND session=? AND event=? AND prior IS NULL`)
  const summary = db.prepare(`SELECT count(*) AS count,count(prior) AS paired,
    avg(prior) AS prior,avg(subsequent) AS subsequent FROM compactions WHERE scope=? HAVING count(*)>0`)
  const cause = db.prepare("INSERT INTO failure_causes(scope,session,run,reason) VALUES (?,?,?,?)")
  const step = db.prepare(`INSERT INTO step_times(scope,event,started,ended)
    SELECT scope,event,?,? FROM usage_events WHERE scope=? AND event=?
    ON CONFLICT(scope,event) DO UPDATE SET started=excluded.started
    WHERE step_times.started IS NULL AND excluded.started IS NOT NULL`)
  const begin = db.prepare(`INSERT OR IGNORE INTO solo_tasks(scope,session,run,started)
    SELECT scope,session,?,? FROM usage_sessions WHERE scope=? AND session=? AND parent IS NULL`)
  const finish = db.prepare(`UPDATE solo_tasks SET ended=?,final=?,passed=?,rejected=?,inconclusive=?
    WHERE scope=? AND session=? AND run=? AND ended IS NULL AND started<=?
      AND started=(SELECT max(started) FROM solo_tasks WHERE scope=? AND session=?)`)
  // A new start supersedes an unfinished run. Its missing final stays visible,
  // but that open interval never participates in cost or duration comparisons.
  const solo = db.prepare(`
    WITH timed AS (
      SELECT s.parent,e.session,e.label,coalesce(t.started,t.ended) AS at,
        CASE WHEN t.started IS NOT NULL THEN e.input+e.output+e.reasoning+e.cache_write END AS tokens
      FROM usage_events e JOIN step_times t USING(scope,event) JOIN usage_sessions s USING(scope,session)
      WHERE e.scope=? AND (e.label LIKE 'solo %' OR e.label LIKE 'scout %' OR e.label='?')
    )
    SELECT a.run,a.final,f.reason,a.passed,a.rejected,a.inconclusive,a.ended-a.started AS ms,
      total(t.tokens) FILTER (WHERE t.session=a.session) AS solo,
      total(t.tokens) FILTER (WHERE t.parent=a.session) AS scout,
      count(DISTINCT t.session) FILTER (WHERE t.parent=a.session) AS scouts,
      count(t.session)-count(t.tokens) AS missing, count(*) FILTER (WHERE t.session=a.session) AS steps
    FROM solo_tasks a LEFT JOIN failure_causes f USING(scope,session,run)
    LEFT JOIN timed t ON t.at>=a.started AND t.at<a.ended AND
      ((t.session=a.session AND (t.label LIKE 'solo %' OR t.label='?'))
        OR (t.parent=a.session AND (t.label LIKE 'scout %' OR t.label='?')))
    WHERE a.scope=? GROUP BY a.session,a.run ORDER BY a.started DESC
  `)
  // Resolve the original owner on read so a late escalation link includes its
  // successor. Only count steps STARTED after the first recorded correction.
  const workers = db.prepare(`
    WITH RECURSIVE chain(scope,task,session,started,earliest,latest) AS (
      SELECT scope,session,session,started,started,latest FROM task_owners WHERE scope=? AND previous IS NULL
      UNION ALL
      SELECT c.scope,c.task,o.session,c.started,o.started,o.latest FROM chain c JOIN task_owners o
        ON o.scope=c.scope AND o.previous=c.session
    ), corrections AS (
      SELECT m.scope,m.task,count(*) AS reworks,count(t.created) AS dated,min(t.created) AS first
      FROM task_marks m LEFT JOIN rework_times t USING(scope,task,kind,round)
      WHERE m.scope=? AND m.kind='rework' GROUP BY m.task
    )
    SELECT c.task,max(t.ended)-c.started AS span,total(t.ended-t.started) AS ms,
      count(e.event) AS steps,count(t.started) AS timed,coalesce(r.reworks,0) AS reworks,
      CASE WHEN count(t.started)=count(*) AND count(e.input+e.output+e.reasoning+e.cache_read+e.cache_write)=count(*)
        AND count(DISTINCT CASE WHEN c.earliest BETWEEN t.started AND t.ended THEN c.session END)=count(DISTINCT c.session)
        AND count(DISTINCT CASE WHEN c.latest BETWEEN t.started AND t.ended THEN c.session END)=count(DISTINCT c.session)
        AND NOT EXISTS (SELECT 1 FROM pending_escalations p WHERE p.scope=c.scope AND p.task=c.task)
        THEN total(e.input+e.output+e.reasoning+e.cache_read+e.cache_write)
      END AS totalTokens,
      CASE WHEN r.reworks=r.dated AND count(t.started)=count(e.event)
        AND count(*) FILTER (WHERE t.started>=r.first AND e.input IS NULL)=0
        THEN sum(e.input+e.output+e.reasoning+e.cache_read+e.cache_write) FILTER (WHERE t.started>=r.first)
      END AS tokens
    FROM chain c LEFT JOIN usage_events e ON e.scope=c.scope AND e.session=c.session AND e.promotion=''
    LEFT JOIN step_times t ON t.scope=e.scope AND t.event=e.event
    LEFT JOIN corrections r ON r.scope=c.scope AND r.task=c.task
    GROUP BY c.task HAVING count(t.started)>0 ORDER BY max(t.ended) DESC
  `)
  return {
    compact(scope: string, event: string, session: string) {
      compact.run(event, scope, session)
    },
    pair(scope: string, session: string, point: { before: number; after: number; event: string }) {
      pair.run(point.before, point.after, scope, session, point.event)
    },
    time(scope: string, event: string, ended: number, ms: number | null) {
      const start = ms !== null && Number.isSafeInteger(ms) && ms >= 0 && ms <= ended ? ended - ms : null
      step.run(start, ended, scope, event)
    },
    record(scope: string, mark: SoloMark) {
      const { session, run, action } = mark
      const now = Date.now()
      if (action === "start") return begin.run(run, now, scope, session).changes === 1
      const saved = finish.run(now, action, mark.passed, mark.rejected, mark.inconclusive,
        scope, session, run, now, scope, session).changes === 1
      if (saved && mark.reason) cause.run(scope, session, run, mark.reason)
      return saved
    },
    read(scope: string): Tracking {
      const compactions = summary.get(scope) as Tracking["compactions"]
      return {
        ...(compactions ? { compactions } : {}),
        solo: (solo.all(scope, scope) as SoloTask[]).filter(x => runPattern.test(x.run)
          && (x.final === null || ["success", "failed", "blocked"].includes(x.final))),
        workers: (workers.all(scope, scope) as WorkerTime[]).filter(x => /^[a-f0-9]{64}$/.test(x.task)),
      }
    },
  }
}
