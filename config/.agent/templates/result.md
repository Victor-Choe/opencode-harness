WRITE_SCOPE: Only listed paths are writable; READ_ONLY takes precedence. NONE forbids edits. Only approved side effects.

## RESULT <same id> → assigning agent

- STATUS: DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED
- BASELINE: <initial state per repo/target>
- CHANGED: <paths, new files and outcome, or none>
- ACCEPTANCE:
  - <each original AC id>: PASS | FAIL | UNVERIFIED — <check reference or reason>
- VERIFIED:
  - <check id>: <workdir + command or inspection> — PASS | FAIL | SKIPPED — <result or skip reason>
- RISKS?: <concerns, failures, attempts>
- QUESTION?: <missing input/decision>

DONE requires all AC and required checks to pass. DONE_WITH_CONCERNS: complete with caveats/gaps. NEEDS_CONTEXT requires QUESTION. BLOCKED: unmet requirement or cannot proceed. Always include partial results and requested extras.
