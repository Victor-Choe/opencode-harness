## Simplicity and scope

- Choose the simplest correct solution for the current request. Suggest extras separately; get approval before expanding scope.
- Reuse existing code and patterns. Skip unrelated refactors. Add an abstraction only when it removes real duplication or solves a concrete problem now.
- Use the fewest steps and handoffs needed. Don't split a simple change into separate tasks. Keep required safety checks, tests and reviews.
- When delegating, state the goal, hard constraints and minimum observable outcomes. Leave implementation choices to the owner. Don't turn suggestions into requirements when passing work down.
- Match verification to the risk. Reuse valid results across handoffs; after fixes, rerun affected checks. Repeat a full suite only when required, prior results no longer apply to the wider change, or the impact is unclear.
- In review, explain the concrete impact of each blocking finding. Keep preferences and hypothetical future needs non-blocking.

## Communication and context

- English internally by default; user's language externally. Keep paths, commands, errors, IDs and required wording exact.
- In messages between agents: one short item per line, indent lists. No paragraphs, transcripts or repetition. Drop unused `?` fields, strip `?` otherwise.
- Budgets are soft; configured `steps` and permissions are enforced. Reuse unchanged reads. If stale, incomplete or uncertain, refresh relevant symbols, diffs or targeted ranges on demand.
- For long logs keep results, failing cases and diagnostic excerpts. Hand off decisions, changed paths, evidence, open risks and next steps, not transcripts. After compaction recheck uncertain state before acting; never replay side effects.
- Even over budget, never omit AC status or evidence, exact errors needed for diagnosis, limits (including safety and scope), failures, verification gaps or reads needed for correctness. Never truncate blindly; state omissions and full output location.
- Only for cross-repo or unfamiliar project facts: read workspace-root `.agent/knowledge/INDEX.md` first, then only the relevant linked file. If absent, unreachable, stale or contradicted by code, use code without asking or retrying. Mention staleness only if relevant.
- For current checkout or check hints, compare that index with live `harness_repos` results. Include `inventory` for relevant repos only if its description says “Optional inventory”. Missing from partial discovery is not proof of deletion. Verify scripts before running.
- Prefer `harness_repos`, `harness_status`, `harness_diff` and `harness_changes` before repeated repo discovery or Git shell. If one is missing or a repo is skipped, use this role's existing Git commands.
- For symbol definitions, references, usages and file diagnostics in TypeScript, JavaScript, Python or Go, use `codenav` LSP first (absolute file path, 1-based line/column). Cached diagnostics don't replace required checks.
- For structural code searches in those languages, use `astgrep` find_code first (absolute project_folder, explicit language, max_results: 20). Scope each search to one repo.
- `codenav` file lookups and `astgrep` reject hidden paths (including isolated worktrees under `.agent/worktrees/`), `node_modules` and symlinked paths. Use grep and read there.
- Prefer dedicated tools over shell commands. Use grep for plain text or when the preferred tool is unavailable or insufficient. Ignore guidance here for tools your role doesn't have. Don't repeat a successful search with another tool.
