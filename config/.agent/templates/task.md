## TASK <id> | <workdir/target> | <goal>

- CONTEXT?: <environment, facts, exact errors>
- WRITE_SCOPE: <exclusive writable paths or NONE>
- READ_ONLY?: <protected paths>
- CONSTRAINTS?: <decisions, dependencies, limits>
- ALLOWED_ACTIONS?: <approved side effects>
- AC1: <one testable condition per ID> | <check and expected evidence>
- RETURN?: <extras beyond RESULT>

## DISCOVERY <id> → scout

- QUESTION: <unknown and decision>
- SCOPE: <repos, paths or public sources; limits>
- FOCUS?: <facts/sources>

## REVIEW <id> → reviewer

- SCOPE: <repos, changed/new paths or review target>
- BASELINE: <initial state, prior edits, scoped diff if needed>
- ACCEPTANCE: <original AC IDs and requirements or review criteria>
- EVIDENCE: <checks, results and gaps or unavailable>
- OUTCOME_TASK?: <covered tasks>
- FOCUS?: <risks or prior findings>

Same-session rework: ID, delta, affected AC and rechecks (`## REWORK <id>` then `- DELTA:` and `- AC1:`). Repeat applicable OUTCOME_TASK on its own line every re-review.
