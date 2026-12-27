import { relative, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { hash, isWorker } from "./metrics.js"

const hints = {
  tests: "Add a regression case that fails before the fix and exercises the changed behavior.",
  migration: "Review upgrade, rollback and data integrity. Execute them only on disposable test data within the task's scope, never on live data.",
  contract: "Check both producers and consumers for compatibility with the changed contract.",
  dependency: "Check manifest and lockfile consistency. Only if the task authorizes installs, validate a clean install in a disposable copy; otherwise report it as unverified.",
}
export type Lesson = keyof typeof hints
export const lessonIDs = Object.keys(hints) as Lesson[]
export const validLesson = (id: unknown): id is Lesson => typeof id === "string" && Object.hasOwn(hints, id)

export const lessonSchema = `
  CREATE TABLE IF NOT EXISTS review_lessons (
    scope TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind='reviewer'),
    round INTEGER NOT NULL, lesson TEXT NOT NULL, reworks INTEGER NOT NULL, passed INTEGER,
    PRIMARY KEY(scope,task,kind,round),
    FOREIGN KEY(scope,task,kind,round) REFERENCES task_marks(scope,task,kind,round) ON DELETE CASCADE
  ) WITHOUT ROWID;
`

// Called only for a newly inserted reviewer mark under the same writer lock.
export function review(db: DatabaseSync, scope: string, task: string, round: number, status: string, lesson?: Lesson) {
  if (status === "changes_required" && validLesson(lesson)) {
    db.prepare(`INSERT INTO review_lessons(scope,task,kind,round,lesson,reworks)
      SELECT ?,?,'reviewer',?,?,count(*) FROM task_marks WHERE scope=? AND task=? AND kind='rework'`)
      .run(scope, task, round, lesson, scope, task)
  } else if (status === "pass") {
    db.prepare(`UPDATE review_lessons SET passed=?
      WHERE scope=? AND task=? AND round<? AND passed IS NULL
      AND reworks < (SELECT count(*) FROM task_marks WHERE scope=? AND task=? AND kind='rework')
      AND NOT EXISTS (SELECT 1 FROM task_marks WHERE scope=? AND task=? AND kind='lead')`)
      .run(round, scope, task, round, scope, task, scope, task)
  }
}

const verified = `
  FROM review_lessons l JOIN task_marks f USING(scope,task,kind,round)
  WHERE l.scope=? AND f.status='changes_required' AND l.passed>l.round
    AND EXISTS (SELECT 1 FROM task_marks m WHERE m.scope=l.scope AND m.task=l.task
      AND m.kind='lead' AND m.status='success')
    AND NOT EXISTS (SELECT 1 FROM task_marks m WHERE m.scope=l.scope AND m.task=l.task
      AND m.kind='reviewer' AND m.round>l.passed AND m.status<>'pass')
`

export function lessonCounts(db: DatabaseSync, scope: string) {
  const rows = db.prepare(`SELECT l.lesson,count(*) AS n ${verified} GROUP BY l.lesson`).all(scope)
  return rows.flatMap(({ lesson, n }) => validLesson(lesson) ? [`${lesson} ${Number(n)}`] : [])
}

export function available(db: DatabaseSync, scope: string, session: string, lesson: Lesson) {
  // A handoff is still the same task, even in a different worker session.
  return !!db.prepare(`WITH RECURSIVE own(session) AS (
    SELECT ? UNION SELECT previous FROM task_owners JOIN own USING(session)
    WHERE scope=? AND previous IS NOT NULL
  ) SELECT 1 ${verified} AND l.lesson=? AND l.task NOT IN own LIMIT 1`).get(session, scope, scope, lesson)
}

const paths: Record<Lesson, RegExp> = {
  tests: /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)test_[^/]+\.py$|(?:\.test|\.spec)\.[^/.]+$|_test\.go$/,
  migration: /(?:^|\/)migrations?\//,
  contract: /(?:^|\/)(?:contracts?|schemas?)\/|(?:^|\/)openapi\.(?:json|ya?ml)$|\.(?:proto|graphql|gql)$/,
  dependency: /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.(?:mod|sum)|pyproject\.toml|requirements\.txt|uv\.lock)$/,
}

export function lessonHints({ workspace, directory, lookup }: {
  workspace: string; directory: string; lookup: (session: string, lesson: Lesson) => boolean
}) {
  const seen = new Map<string, Set<Lesson>>()
  return (agent: string, sessionID: string, files: string[], test: boolean) => {
    if (!sessionID || !(agent === "solo" || isWorker(agent))) return []
    const local = files.map(file => relative(workspace, resolve(directory, file)))
      .filter(path => path !== ".." && !path.startsWith("../"))
    const session = hash(sessionID)
    const checked = seen.get(session) ?? new Set<Lesson>()
    const notes = []
    for (const id of lessonIDs) {
      if (checked.has(id) || !(test && id === "tests" || local.some(file => paths[id].test(file)))) continue
      // Fail closed at capacity rather than replaying hints in evicted sessions.
      if (!seen.has(session) && seen.size >= 256) break
      checked.add(id)
      seen.set(session, checked)
      if (lookup(session, id)) notes.push(`LESSON (${id}): ${hints[id]}`)
    }
    return notes
  }
}
