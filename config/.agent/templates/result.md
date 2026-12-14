## RESULT <same id> → assigning agent

- STATUS: DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED
- BASELINE: <initial state per affected repo or target>
- CHANGED: <paths and outcome; mark new files, or none>
- ACCEPTANCE:
  - <each original AC id>: PASS | FAIL | UNVERIFIED — <check reference or reason>
- VERIFIED:
  - <check id>: <workdir + command or inspection> — PASS | FAIL | SKIPPED — <result or skip reason>
- RISKS?: <concerns, failures and attempts>
- QUESTION?: <specific missing input or decision>

DONE requires all criteria and required checks to pass. DONE_WITH_CONCERNS: completed with caveats or verification gaps. NEEDS_CONTEXT: include QUESTION. BLOCKED: unmet requirement or cannot proceed. Include requested extras and partial results even when blocked.
