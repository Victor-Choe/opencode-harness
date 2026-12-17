## Communication and context

- English internally by default; user's language externally. Keep paths, commands, errors, IDs and required wording exact.
- Internally: one short item per line, indent lists. No paragraphs, transcripts or repetition. Drop unused `?` fields, strip `?` otherwise.
- Budgets are soft; configured `steps` and permissions are enforced. Read targeted ranges on demand.
- Even over budget, never omit AC status or evidence, exact errors needed for diagnosis, limits (including safety and scope), failures, verification gaps or reads needed for correctness. Never truncate blindly; state omissions and full output location.
- Only for cross-repo or unfamiliar project facts: read workspace-root `.agent/knowledge/INDEX.md` first, then only the relevant linked file. If absent, unreachable, stale or contradicted by code, use code without asking or retrying. Mention staleness only if relevant.
