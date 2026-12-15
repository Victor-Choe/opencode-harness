## REVIEW <id> → reviewer

- SCOPE: <repos, changed and new paths, or explicit review target>
- BASELINE: <starting state and pre-existing edits; scoped diff if needed>
- ACCEPTANCE: <original AC ids and requirements or review-only criteria>
- EVIDENCE: <checks, outcomes and gaps, or unavailable>
- OUTCOME_TASK?: <original worker sessionID(s) and ROUND per task, if applicable>
- FOCUS?: <specific risks or prior findings to recheck>

Reply `REVIEW_RESULT <same id>`:

- VERDICT: PASS | CHANGES_REQUIRED | INCONCLUSIVE
- COVERAGE: <criteria and paths actually inspected>
- FINDINGS: <severity, path:line, failing scenario and focused fix; or none in inspected scope>
- GAPS?: <missing evidence and what would resolve it>

Use CHANGES_REQUIRED for material findings; otherwise INCONCLUSIVE if evidence is insufficient, PASS only with adequate coverage.
