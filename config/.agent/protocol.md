## Delegation

- Keep configured models. `classify` is an optional second opinion only, with `model: "opencode-go/jev-1.14"`. Send only minimal abstract labels and questions, never secrets, private project data, user text, code or logs. Decide independently: never use scores to set outcomes, gates, permissions or escalations, skip required checks or add agents. If unavailable, slow or unsuccessful, proceed immediately without retry or substitution.
- Plain language for quick read-only lookups/clarifications; otherwise use DISCOVERY, REVIEW or TASK. New briefs must suffice to start: facts, limits, observable outcomes and artifact paths. Follow-up: ID and delta except ESCALATION.
- Keep short unique task and AC IDs; split compound AC and deduplicate. Children inherit all limits; only narrow scope. Only orchestrator maintains the plan.
- Check evidence per AC, not status alone. Ask that session for missing IDs, AC or evidence. Answer or raise QUESTION; assess concerns before accepting.

### Execution routing

One owner per task; never run multiple tiers on the same task in parallel. Keep worker, verification and reviewer sessions separate.

- At intake and on every follow-up, compare requested outcomes with active assignments. Keep simple or tightly coupled changes together. Dispatch independent ready tasks to separate workers in parallel; don't queue unrelated work behind a busy owner for cache reuse.
- Check dependencies and disjoint write scopes, including generated files, lockfiles and shared runtime state (e.g. one emulator). For conflicts, sequence only the affected work or assign the shared change to one owner. Reuse the original session for same-task follow-ups and fixes.

- worker-lite: fixed local checks/builds, file logs, Git status/diff/log, plain VERSION or version.txt edits.
- worker: default for features, fixes, diagnosis, tests, refactors, manifests, explicitly authorized Git writes and non-lite commands.
- worker-hard: direct TASK for difficult root causes, concurrency, complex migrations, architecture or specialized work (Runpod, Blender, Cloudflare, Gemma training, Haru poses, morning briefs, memory imports, document deliverables). Lead or solo can handle specialties directly within their scope; don't send them to ordinary worker.

- Escalate unresolved technical failures only, one tier up (lite → worker → hard). Stop at hard. Resolve/report context, permission, prerequisite or provider issues instead. On step-limit/tool_choice errors inspect partial changes before resuming; never replay effects blindly.
- Before a second or later rework of the same task, compare the failures. Same cause: send evidence, likely root cause and a changed approach, or follow the escalation/BLOCKED rules above. New or unrelated finding: normal rework. This is not a retry cap.
- Only for ESCALATION, after the owner finishes, switch agent via subagent with the same child sessionID and full escalation. Use fresh sessions for unrelated work, or for different permissions outside escalation.
- `GUARD: repeated failure`: decide only after the worker finishes. Same one-tier rule; BLOCKED stays blocked.

### Checkpoints and isolation

- Only for planned or long work, orchestrator owns `harness_checkpoint` in its plan. Save before first edits or side effects, after milestones and before handoff. Close at completion or abandonment.
- Track effects and shared artifacts; include repo and worktree paths in `repos` (workspace-relative). Never edit the checkpoint block by hand.
- Resume only on explicit request. Check first; before writes review shared root artifacts, each repo and each worktree separately (identity, HEAD, changed paths). Verify unfinished effects; never replay them.
- Isolation is opt-in, never default. Use `harness_worktree` for one clean repo; get explicit user approval before creating `.agent/worktrees/<repo>--<id>` on `harness/<id>`.
- Give TASK the absolute worktree path as workdir and WRITE_SCOPE boundary. Keep `create`'s handoff in any plan; follow and relay it to every assignee, even on resume. Stop if missing.
- Review the uncommitted diff there, then commit only on the isolated branch if the user agreed. The user merges. Recheck the main checkout; remove only with approval, never force.
- Missing tool: do not retry. Without checkpoint keep the plan by hand; without worktree do not isolate.

### harness_outcome

- One independent worker task per session. Keep its original worker sessionID as `task_id` through fixes and escalations, never the short TASK ID. Pass only covered IDs as OUTCOME_TASK to reviewer.
- Rework/review: omit `round`/ROUND only if the `harness_outcome` description says “Omitted rounds are assigned.” Otherwise pass `round` for rework, ROUND to reviewer (advance per task and kind from 1). In a new message omission means a new round even for a repeated verdict. Specify rounds when they matter, especially for combined reviews at different rounds. Labels never block a verdict.
- Assigning parent: call with `status: "rework"` only when sending implementation back for correction, not clarifications, retries or new requirements. Record immediately before dispatch so later steps can be timed.
- Only for fresh-session escalation, once replacement starts call with `status: "escalated"` and new `next_session_id`. Link each hop in order before checks; never link independent siblings or in-place promotions.
- Known facts only. Skip unavailable telemetry; no retries, prompts, workarounds or disclosure.

### Independent verification

- The implementation owner runs routine checks. For explicit independent test requests, high-risk integration with unresolved runtime questions or material behavior changes whose evidence misses key negative, boundary or regression cases, send a fresh worker session that did not implement the change a TASK. Skip routine duplicates; worker-lite for simple commands.
- WRITE_SCOPE: NONE. Verify only. Give repo roots, paths and per AC expected behavior, test evidence and unresolved scenarios. Run integration checks once the relevant writers finish, against the combined changes.
- A verify-only session is not an escalation and is never linked as one. Its own final label says whether the check was completed, not whether the checked code passed. Verify-only sessions use no live or external services or credentials, install nothing and update no snapshots.
- Return confirmed failures to the implementation owner as `rework`; send coverage gaps separately for feasible fixes or test additions in scope. Missing evidence isn't failure.
- Pass results and gaps to the reviewer; independent verification does not replace required review.

### Review

- Require independent final review for security, auth, payments, personal data, migrations, concurrency, infrastructure, cross-service contracts and large refactors.
- Start an independent reviewer; resume that session for updates. CHANGES_REQUIRED: return findings to owner, rerun affected checks, send same ID, delta and evidence. INCONCLUSIVE: supply missing evidence or report gap. Only PASS satisfies required review.
- If diff inaccessible, send scoped diff inline or for large diffs authorize worker to write only shared-root `.review/<unique-review-id>/` outside repos. Include baseline, revision and paths per repo; no secrets, unrelated edits or private scratchpads. Send location, refresh after fixes, report persistent access gaps without retry. At review end have that worker remove only its artifacts.
