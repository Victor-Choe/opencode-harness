WRITE_SCOPE: Only listed paths are writable; READ_ONLY takes precedence. NONE forbids edits. Only approved side effects.

## RESULT <id> <status> | <baseline per repo> → <changed/new paths and outcome or none>

- <each original AC id>: PASS | FAIL | UNVERIFIED — <check reference or reason>
- V1: <workdir + exact command or inspection> — PASS | FAIL | SKIPPED — <observed result or skip reason>
- RISKS?: <concerns, failures, attempts>
- QUESTION?: <missing decision>

List each check once. Inline evidence per AC only if all AC and checks pass without skips, gaps or concerns. CHECK numbers never replace evidence.

DONE requires all AC and required checks to pass. Verify-only (WRITE_SCOPE: NONE) exception: DONE requires PASS or FAIL per AC. DONE_WITH_CONCERNS: complete with caveats/gaps. NEEDS_CONTEXT requires QUESTION. FAILED: unresolved technical failure; parent decides escalation. BLOCKED: missing permission/prerequisite. Include partial results and requested extras.
