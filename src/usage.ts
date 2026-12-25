import type { DatabaseSync } from "node:sqlite"
import { validLabel, validVariant, type Observation } from "./metrics.js"

// Separate from the 128-row latency window. Keep event keys until the entire
// tree expires so overlapping subscribers can enrich, but never double-charge.
export const usageSchema = `
  CREATE TABLE IF NOT EXISTS usage_sessions (
    scope TEXT NOT NULL, session TEXT NOT NULL, parent TEXT,
    observed INTEGER NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY (scope, session)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS usage_children ON usage_sessions(scope, parent);
  CREATE TABLE IF NOT EXISTS usage_events (
    scope TEXT NOT NULL, event TEXT NOT NULL, session TEXT NOT NULL,
    promotion TEXT NOT NULL, label TEXT NOT NULL, variant TEXT NOT NULL,
    cost REAL, input INTEGER, output INTEGER, reasoning INTEGER, cache_read INTEGER, cache_write INTEGER,
    PRIMARY KEY (scope, event),
    FOREIGN KEY (scope, session) REFERENCES usage_sessions(scope, session) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS usage_by_session ON usage_events(scope, session);
`

// Resolve ancestry at query time: a parent creation can arrive after its
// children. Every missing ancestor gets a placeholder until linked.
const tree = `
  WITH RECURSIVE tree(session, root, observed, updated) AS (
    SELECT session, session, observed, updated FROM usage_sessions WHERE scope = ? AND parent IS NULL
    UNION ALL
    SELECT s.session, t.root, t.observed, s.updated FROM tree t
      JOIN usage_sessions s ON s.scope = ? AND s.parent = t.session
  )
`

export type UsageGroup = {
  root: string; session: string; observed: number
  label: string; variant: string; promotion: string; count: number
  cost: number; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number
  missingTokens: number; missingCost: number
}

export function usageHistory(db: DatabaseSync) {
  const ensure = db.prepare(`
    INSERT OR IGNORE INTO usage_sessions(scope,session,observed,updated) VALUES (?,?,0,?)
  `)
  const link = db.prepare(`
    UPDATE usage_sessions SET parent = ?, observed = 1, updated = max(updated, ?)
    WHERE scope = ? AND session = ?
  `)
  const touch = db.prepare(`
    UPDATE usage_sessions SET updated = max(updated, ?) WHERE scope = ? AND session = ?
  `)
  const put = db.prepare(`
    INSERT INTO usage_events(scope,event,session,promotion,label,variant,cost,input,output,reasoning,cache_read,cache_write)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope,event) DO UPDATE SET
      label = CASE WHEN usage_events.label = '?' THEN excluded.label ELSE usage_events.label END,
      variant = CASE WHEN usage_events.variant = '' THEN excluded.variant ELSE usage_events.variant END,
      cost = coalesce(usage_events.cost, excluded.cost),
      input = coalesce(usage_events.input, excluded.input),
      output = coalesce(usage_events.output, excluded.output),
      reasoning = coalesce(usage_events.reasoning, excluded.reasoning),
      cache_read = coalesce(usage_events.cache_read, excluded.cache_read),
      cache_write = coalesce(usage_events.cache_write, excluded.cache_write)
  `)
  const prune = db.prepare(`${tree}
    DELETE FROM usage_sessions WHERE scope = ? AND session IN (
      SELECT session FROM tree WHERE root IN (
        SELECT root FROM tree GROUP BY root ORDER BY max(updated) DESC, root DESC LIMIT -1 OFFSET 128
      )
    )
  `)
  const select = db.prepare(`${tree}
    SELECT t.root, t.session, t.observed, e.label, e.variant, e.promotion, count(*) AS count,
      total(e.cost) AS cost, total(e.input) AS input, total(e.output) AS output,
      total(e.reasoning) AS reasoning, total(e.cache_read) AS cacheRead, total(e.cache_write) AS cacheWrite,
      count(*) - count(e.input) AS missingTokens, count(*) - count(e.cost) AS missingCost
    FROM tree t JOIN usage_events e ON e.scope = ? AND e.session = t.session
    GROUP BY t.root, t.session, e.label, e.variant, e.promotion
    ORDER BY max(t.updated) DESC, t.root, t.session
  `)
  return {
    append(scope: string, created: number, event: string, row: Observation) {
      const added = ensure.run(scope, row.session, created).changes
      if (row.kind === "session") {
        if (row.parent) ensure.run(scope, row.parent, created)
        link.run(row.parent ?? null, created, scope, row.session)
      } else if (row.kind === "compaction") {
        touch.run(created, scope, row.session)
      } else if (row.kind !== "owner") {
        touch.run(created, scope, row.session)
        const step = row.kind === "usage" ? row : undefined
        put.run(scope, event, row.session, row.kind === "promotion" ? row.to : "",
          step?.label ?? "", step?.variant ?? "", step?.cost ?? null,
          ...(step?.tokens ?? [null, null, null, null, null]))
      }
      if (added || row.kind === "session") prune.run(scope, scope, scope)
    },
    read(scope: string) {
      const groups = select.all(scope, scope, scope) as UsageGroup[]
      return groups.filter(row => /^[a-f0-9]{64}$/.test(row.root) && /^[a-f0-9]{64}$/.test(row.session)
        && typeof row.label === "string" && validLabel(row.label)
        && typeof row.variant === "string" && validVariant(row.variant)
        && ["", "worker", "worker-hard", "skip_escalation"].includes(row.promotion))
    },
  }
}
