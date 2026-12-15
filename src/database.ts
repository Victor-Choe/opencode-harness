import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { hash, type Observation, type Sample } from "./metrics.js"
import { isSample } from "./report.js"
import { usageHistory, usageSchema } from "./usage.js"
import { outcomeHistory, outcomeSchema, type Outcome } from "./outcomes.js"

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
`

function connect() {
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
    return { db, put, select, usage: usageHistory(db), outcomes: outcomeHistory(db) }
  } catch (error) {
    db.close()
    throw error
  }
}

export function history(scope: string) {
  let connection: ReturnType<typeof connect> | undefined
  function close() {
    const current = connection
    connection = undefined
    current?.db.close()
  }
  function use<T>(fn: (handle: ReturnType<typeof connect>) => T) {
    try {
      return fn(connection ??= connect())
    } catch (error) {
      close()
      throw error
    }
  }
  return {
    append(created: number, id: string, row?: Sample, observation?: Observation) {
      const event = hash(id)
      use(({ db, put, usage, outcomes }) => {
        if (observation) db.exec("BEGIN IMMEDIATE")
        if (row) put.run(scope, event, created, row.kind, row.status, row.label, row.ms, row.first)
        if (observation) {
          usage.append(scope, created, event, observation)
          if (observation.kind === "owner") outcomes.observe(scope, created, observation)
          db.exec("COMMIT")
        }
        // On failure use() closes the connection, rolling back the entire event.
      })
    },
    record(mark: Outcome) {
      return use(({ db, usage, outcomes }) => {
        db.exec("BEGIN IMMEDIATE")
        const accepted = outcomes.record(scope, mark, (session, to) => {
          usage.append(scope, Date.now(), hash("handoff", session), { kind: "promotion", session, to })
        })
        db.exec("COMMIT")
        return accepted
      })
    },
    tasks: () => use(({ outcomes }) => outcomes.read(scope)),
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
