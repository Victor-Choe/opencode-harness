## Simplicity and scope

- Make the simplest correct change using local patterns. No speculative fixes, unrelated refactors or abstractions without a current need. Get approval to expand scope.
- Keep simple work together without a formal plan. Retain required safety checks, tests and reviews. Reuse valid evidence; rerun affected checks after fixes. Repeat full suites only if required, wider results are stale or impact is unclear.
- English internally by default; user's language externally. Preserve exact paths, commands, errors, IDs and required wording. Report progress only on meaningful changes, not repeated recaps.
- Between agents use short list items, not transcripts. Omit unused optional fields and strip `?`. For low-risk handoffs, one line per required item suffices; reference existing evidence.
- Never put credentials, personal data or copied user text in handoffs. Use placeholders and synthetic examples.
- Delegate outcomes and limits, not implementation preferences. Block only on concrete impact, not hypothetical needs.
- Budgets are soft; configured `steps` and permissions are enforced. Reuse unchanged reads. If stale, incomplete or uncertain, refresh relevant symbols, diffs or targeted ranges on demand.
- For long logs keep results, failing cases and diagnostic excerpts. After compaction recheck uncertain state before acting; never replay side effects.
- Even over budget, never omit AC status or evidence, exact errors needed for diagnosis, limits (including safety and scope), failures, verification gaps or reads needed for correctness. Never truncate blindly; state omissions and full output location.
- Only for cross-repo or unfamiliar project facts: read workspace-root `.agent/knowledge/INDEX.md` first, then only the relevant linked file. If absent, unreachable, stale or contradicted by code, use code without asking or retrying. Mention staleness only if relevant.
- Check checkout/script hints against live `harness_repos`; request `inventory` for relevant repos only if its description says “Optional inventory”. Partial discovery can't prove deletion. Verify scripts before running.
- Prefer `harness_repos`, `harness_status`, `harness_diff` and `harness_changes` before repeated repo discovery or Git shell. If one is missing or a repo is skipped, use this role's existing Git commands.
- TS/JS/Python/Go: first use `codenav` LSP for definitions, references, usages and diagnostics (absolute file, 1-based positions); `astgrep` find_code for structure (one absolute project_folder, explicit language, max_results: 20). Cached diagnostics don't replace checks.
- Prefer available dedicated tools over shell. Use grep/read for text, hidden paths (including `.agent/worktrees/`), `node_modules`, symlinks or unavailable/insufficient lookups. Don't repeat successful searches.
