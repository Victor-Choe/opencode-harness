import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { hash, isWorker, type Observation, type Sample } from "./metrics.js"
import { isSample } from "./report.js"
import { analysisStore, enqueue, intelligenceSchema } from "./intelligence.js"
import { available, lessonCounts, lessonSchema, type Lesson } from "./lessons.js"
import { usageHistory, usageSchema } from "./usage.js"
import { outcomeHistory, outcomeSchema, type Outcome } from "./outcomes.js"
import { trackingHistory, trackingSchema, type SoloMark } from "./tracking.js"
import type { TraceEvent } from "./trace.js"

const load = createRequire(import.meta.url)
// The SDK may add a reload query to the module URL. Neither the host's
// working directory nor the observed project's location is a storage root.
const root = dirname(dirname(fileURLToPath(import.meta.url)))

function check(path: string, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))
    throw new Error("Unsafe harness storage")
  return true
}

export function databasePath() {
  const info = lstatSync(root)
  if (realpathSync(root) !== root || !info.isDirectory() || (info.mode & 0o022)
    || (process.getuid && info.uid !== process.getuid())) throw new Error("Unsafe harness root")
  const dir = join(root, "data")
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  if (!check(dir, true)) throw new Error("Missing harness directory")
  return join(dir, "harness.db")
}

export function databaseExists(path: string) {
  const dir = dirname(path)
  if (!check(dir, true) || realpathSync(dir) !== dir) throw new Error("Unsafe harness directory")
  let exists = check(path)
  for (const suffix of ["-journal", "-shm", "-wal"]) {
    if (check(path + suffix) && !exists) {
      // Another writer may have initialized the database since the first stat.
      exists = check(path)
      if (!exists) throw new Error("Orphan harness sidecar")
    }
  }
  return exists
}

function filename() {
  const path = databasePath()
  if (!databaseExists(path)) {
    try {
      closeSync(openSync(path, "wx", 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !check(path)) throw error
    }
  }
  return path
}

export const schema = `
  CREATE TABLE IF NOT EXISTS samples (
    scope TEXT NOT NULL, event TEXT NOT NULL, created INTEGER NOT NULL,
    kind TEXT NOT NULL, status TEXT NOT NULL, label TEXT NOT NULL,
    ms INTEGER, first INTEGER, PRIMARY KEY (scope, event)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS prune_samples AFTER INSERT ON samples BEGIN
    DELETE FROM samples WHERE scope = NEW.scope AND event IN (
      SELECT event FROM samples WHERE scope = NEW.scope
      ORDER BY created DESC, event DESC LIMIT -1 OFFSET 128
    );
  END;
  ${usageSchema}
  ${outcomeSchema}
  ${lessonSchema}
  ${trackingSchema}
  ${intelligenceSchema}
`

function connect(degraded: () => void) {
  const path = filename()
  // Only the shared synchronous API is used. The CLI host runs Bun; the Node
  // SDK and tests have a different built-in SQLite driver.
  const db: DatabaseSync = process.versions.bun
    ? new (load("bun:sqlite").Database)(path, { readwrite: true, create: false })
    : new (load("node:sqlite").DatabaseSync)(path)
  try {
    db.exec(`
      PRAGMA busy_timeout = 100;
      PRAGMA trusted_schema = OFF;
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      ${schema}
    `)
    // Enrichment and pruning happen in the writer's single SQLite transaction.
    const put = db.prepare(`
      INSERT INTO samples (scope, event, created, kind, status, label, ms, first)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, event) DO UPDATE SET
        label = CASE WHEN samples.label = '?' THEN excluded.label ELSE samples.label END,
        ms = coalesce(samples.ms, excluded.ms),
        first = coalesce(samples.first, excluded.first)
    `)
    const select = db.prepare(`
      SELECT kind, status, label, ms, first FROM samples
      WHERE scope = ? ORDER BY created DESC, event DESC LIMIT 128
    `)
    const usage = usageHistory(db)
    const outcomes = outcomeHistory(db, (scope, session, to, at) => {
      // Replayed owner events must not make an old tree look active today.
      usage.append(scope, at ?? Date.now(), hash("handoff", session), { kind: "promotion", session, to })
    }, degraded)
    return { db, put, select, usage, outcomes, tracking: trackingHistory(db) }
  } catch (error) {
    db.close()
    throw error
  }
}

export function history(scope: string, degraded = () => {}) {
  let connection: ReturnType<typeof connect> | undefined
  function close() {
    const current = connection
    connection = undefined
    current?.db.close()
  }
  function use<T>(fn: (handle: ReturnType<typeof connect>) => T) {
    try {
      connection ??= connect(degraded)
      return fn(connection)
    } catch (error) {
      close()
      throw error
    }
  }
  return {
    append(created: number, id: string, row?: Sample, observation?: Observation) {
      const event = hash(id)
      return use(({ db, put, usage, outcomes, tracking }) => {
        if (observation) db.exec("BEGIN IMMEDIATE")
        if (row) put.run(scope, event, created, row.kind, row.status, row.label, row.ms, row.first)
        if (observation) {
          if (observation.kind !== "non-worker") usage.append(scope, created, event, observation)
          if (observation.kind === "usage") tracking.time(scope, event, created, row?.ms ?? null)
          if (observation.kind === "compaction") tracking.compact(scope, event, observation.session)
          if (observation.kind === "usage" && observation.pair) tracking.pair(scope, observation.session, observation.pair)
          // A paired end may be the first evidence if the start preceded session.created.
          if (observation.kind === "non-worker" || (observation.kind === "usage" && observation.label !== "?"
            && !isWorker(observation.label.split(" ")[0]!))) outcomes.nonWorker(scope, observation.session)
          const first = observation.kind === "owner" && outcomes.observe(scope, created, observation)
          db.exec("COMMIT")
          // Claim before any asynchronous lookup. Only the inserting subscriber
          // can attach a profile; old owners and failed reads stay unknown.
          if (first) return (id: string) => use(handle => handle.outcomes.profile(scope, observation.session, created, id))
        }
        // On failure use() closes the connection, rolling back the entire event.
      })
    },
    analysis: (context: boolean) => use(({ db }) => analysisStore(db, scope, context)),
    record(mark: Outcome, exits?: number[], events?: TraceEvent[]) {
      return use(({ db, outcomes }) => {
        db.exec("BEGIN IMMEDIATE")
        const reason = outcomes.record(scope, mark, () => {
          if (exits) {
            try { enqueue(db, scope, mark.task, "", exits, events) } catch { degraded() }
          }
        })
        db.exec("COMMIT")
        return reason
      })
    },
    tasks: () => use(({ outcomes }) => outcomes.read(scope)),
    lessons() {
      try { return use(({ db }) => lessonCounts(db, scope)) } catch { degraded(); return [] }
    },
    available(session: string, id: Lesson) {
      try { return use(({ db }) => available(db, scope, session, id)) } catch { degraded(); return false }
    },
    solo: (mark: SoloMark, exits?: number[], events?: TraceEvent[]) => use(({ db, tracking }) => {
      db.exec("BEGIN IMMEDIATE")
      const saved = tracking.record(scope, mark)
      if (saved && mark.action !== "start" && exits) {
        try { enqueue(db, scope, mark.session, mark.run, exits, events) } catch { degraded() }
      }
      db.exec("COMMIT")
      return saved
    }),
    tracking: () => use(({ tracking }) => tracking.read(scope)),
    usage: () => use(({ usage }) => usage.read(scope)),
    read() {
      return use(({ select }) => {
        const values: unknown[] = select.all(scope)
        return values.filter(isSample)
      })
    },
    close,
  }
}
