import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { hash, type Sample } from "./metrics.js"
import { isSample } from "./report.js"

const load = createRequire(import.meta.url)

function check(path: string, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))
    throw new Error("Unsafe harness storage")
  return true
}

function filename() {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  if (!isAbsolute(base)) throw new Error("Expected an absolute data directory")
  const dir = join(base, "opencode-harness")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!check(dir, true)) throw new Error("Missing harness directory")
  const path = join(dir, "harness.db")
  if (!check(path)) {
    try {
      closeSync(openSync(path, "wx", 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !check(path)) throw error
    }
  }
  for (const suffix of ["-journal", "-shm", "-wal"]) check(path + suffix)
  return path
}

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
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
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
    return { db, put, select }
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
    append(created: number, id: string, row: Sample) {
      use(({ put }) => put.run(scope, hash(id), created, row.kind, row.status, row.label, row.ms, row.first))
    },
    read() {
      return use(({ select }) => {
        const values: unknown[] = select.all(scope)
        return values.filter(isSample)
      })
    },
    close,
  }
}
