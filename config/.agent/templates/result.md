WRITE_SCOPE: Only listed paths are writable; READ_ONLY takes precedence. NONE forbids edits. Only approved side effects.

## RESULT <same id> → assigning agent

- STATUS: DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | FAILED | BLOCKED
- BASELINE: <initial state per repo/target>
- CHANGED: <paths, new files and outcome, or none>
- ACCEPTANCE:
  - <each original AC id>: PASS | FAIL | UNVERIFIED — <check reference or reason>
- VERIFIED:
  - <check id>: <workdir + command or inspection> — PASS | FAIL | SKIPPED — <result or skip reason>
- RISKS?: <concerns, failures, attempts>
- QUESTION?: <missing input/decision>

DONE requires all AC and required checks to pass. For a verify-only TASK (WRITE_SCOPE: NONE), DONE means every AC was checked with a PASS or FAIL result; report failures under ACCEPTANCE. DONE_WITH_CONCERNS: complete with caveats/gaps. NEEDS_CONTEXT requires QUESTION. FAILED: an unresolved technical failure; the assigning agent decides on escalation. BLOCKED: a missing permission or external prerequisite prevents completion. Always include partial results and requested extras.
