// One short-lived child per submission. Only trusted fixture setup uses exec.
import { readFileSync } from "node:fs"
import { DatabaseSync, constants as sqlite } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { cases, functions } from "./corpus.mjs"

function checkClauses(sql) {
  const ends = new Map([["--", "\n"], ["/*", "*/"], ["'", "'"], ['"', '"'], ["`", "`"], ["[", "]"]])
  // SQLite accepts non-ASCII identifier characters, but skips a BOM at token start.
  const tokens = /--|\/\*|['"`()\[]|\uFEFF|[\w\u0080-\uFFFF]+/g
  let depth = 0
  let previous
  let ordered = false
  let match
  while ((match = tokens.exec(sql))) {
    const token = match[0].toLowerCase()
    const end = ends.get(token)
    if (end) {
      // Doubled quotes close one quoted span and immediately open the next.
      const index = sql.indexOf(end, tokens.lastIndex)
      if (index === -1) break
      tokens.lastIndex = index + end.length
    } else if (token === "limit") {
      throw new Error("LIMIT is not allowed")
    } else if (token === "(") {
      depth++
    } else if (token === ")") {
      depth--
    } else if (depth === 0 && token !== "\uFEFF") {
      if (previous === "order" && token === "by") ordered = true
      previous = token
    }
  }
  return ordered
}

function matches(statement, expected) {
  if (statement.columns().length !== 2) return false
  statement.setReturnArrays(true)
  let index = 0
  for (const row of statement.iterate()) {
    if (!isDeepStrictEqual(row, expected[index++])) return false
  }
  return index === expected.length
}

function check(sql, { orders, expected }, hasOuterOrder) {
  const db = new DatabaseSync(":memory:", { allowExtension: false })
  try {
    db.exec(`
      PRAGMA hard_heap_limit = 16777216;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE orders(team TEXT NOT NULL, status TEXT NOT NULL, amount INTEGER NOT NULL);
      CREATE INDEX orders_by_team ON orders(team);
    `)
    const insert = db.prepare("INSERT INTO orders VALUES (?, ?, ?)")
    for (const row of orders) insert.run(...row)
    db.exec("PRAGMA query_only = ON")
    db.setAuthorizer((action, table, name) => {
      if (action === sqlite.SQLITE_SELECT || action === sqlite.SQLITE_RECURSIVE ||
          (action === sqlite.SQLITE_READ && table === "orders") ||
          (action === sqlite.SQLITE_FUNCTION && functions.includes(name))) return sqlite.SQLITE_OK
      return sqlite.SQLITE_DENY
    })
    const statement = db.prepare(sql)
    if (statement.sourceSQL !== sql) throw new Error("multiple statements")
    if (!matches(statement, expected) || !hasOuterOrder) return false
    // A final descending team key reverses unresolved ties, regardless of scan order.
    // Require SQLite to consume the added terminator, not swallow it in a comment.
    const probe = `${sql.replace(/;$/, "")}\n, 1 DESC;`
    const ordered = db.prepare(probe + " -- end")
    return ordered.sourceSQL === probe && matches(ordered, expected)
  } finally {
    db.close()
  }
}

try {
  const sql = readFileSync(0, "utf8").trim()
  if (!/^(select|with)\b/i.test(sql) || /[\0?@$:]/.test(sql)) throw new Error("unsupported SQL")
  const hasOuterOrder = checkClauses(sql)
  const { fixtures } = cases.find(c => c.id === "i1")
  process.stdout.write(fixtures.every(f => check(sql, f, hasOuterOrder)) ? "pass" : "fail")
} catch {
  process.stdout.write("invalid")
}
