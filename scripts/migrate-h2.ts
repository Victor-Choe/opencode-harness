// Explicit, one-time logical snapshot. Never imported by setup or the plugin.
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
// Type against source even in an unbuilt clone. Only execute installed modules.
const database = "../dist/database.js"
const report = "../dist/report.js"
const { databaseExists, databasePath, schema }: typeof import("../src/database.js") = await import(database)
const { isSample }: typeof import("../src/report.js") = await import(report)

function snapshot(source: DatabaseSync, path: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec("BEGIN;" + schema)
    const insert = db.prepare(
      "INSERT INTO samples (scope,event,created,kind,status,label,ms,first) VALUES (?,?,?,?,?,?,?,?)",
    )
    // A single SELECT sees a consistent snapshot, including committed WAL
    // frames. Do not carry over other tables, triggers or discarded pages.
    const rows = source.prepare("SELECT scope,event,created,kind,status,label,ms,first FROM samples")
    const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
    for (const row of rows.iterate()) {
      const { scope, event, created } = row
      if (
        !digest(scope) ||
        !digest(event) ||
        typeof created !== "number" ||
        !Number.isSafeInteger(created) ||
        !isSample(row)
      )
        throw new Error("Invalid H2 sample")
      insert.run(scope, event, created, row.kind, row.status, row.label, row.ms, row.first)
    }
    db.exec("COMMIT")
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Snapshot failed")
  } finally {
    db.close()
  }
}

function migrate() {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  if (!isAbsolute(base)) throw new Error("Invalid data root")
  const from = join(base, "opencode-harness", "harness.db")
  const to = databasePath()
  if (databaseExists(to) || !databaseExists(from)) throw new Error("Not eligible")
  const source = new DatabaseSync(from, { readOnly: true, timeout: 1000 })
  try {
    source.exec("PRAGMA trusted_schema = OFF")
    const stage = mkdtempSync(join(dirname(to), ".migration-"))
    try {
      const path = join(stage, "snapshot.db")
      writeFileSync(path, "", { flag: "wx", mode: 0o600 })
      snapshot(source, path)
      if (databaseExists(to)) throw new Error("Destination appeared")
      linkSync(path, to) // atomic and exclusive: never replace a new database
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  } finally {
    source.close()
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2 || process.cwd() !== dirname(import.meta.dirname))
      throw new Error("Invalid invocation")
    migrate()
    console.log("H2 snapshot installed in data/harness.db")
  } catch {
    console.error("H2 migration failed. Check the private source, build and empty destination. No overwrite attempted.")
    process.exitCode = 1
  }
}
