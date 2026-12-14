## Delegation rules for lead and orchestrator

- Keep configured models. Use plain language for quick read-only lookups and clarifications. No plan for direct work.
- Use DISCOVERY for research, REVIEW for independent review, TASK for implementation, coordination or execution. Send only the filled request, not template paths or reply schemas.
- New session: give a self-contained brief with relevant facts and limits. Reference large artifacts by path. Same session: send only ID and changes.
- Assign short unique IDs. Keep task and AC IDs through replies, fixes, review and escalation. Before sending, split compound criteria and remove duplication.
- Check evidence per AC. Request missing IDs, criteria or evidence from the same session. Never assume success from status alone.
- NEEDS_CONTEXT: answer QUESTION or raise the decision. DONE_WITH_CONCERNS: assess impact before accepting.

### Execution routing

Pick one owner directly. Do not run tiers in parallel on the same task.

- worker-lite: bounded commands, builds, checks, log collection, explicitly requested Git operations and mechanical version edits.
- worker: default for feature work, bug fixes, diagnosis, tests and ordinary refactors.
- worker-hard: direct TASK for difficult root causes, concurrency, complex migrations or architectural changes. No prior failure needed.

On technical failure, hand off only the unresolved issue one tier up (lite → worker → hard) with ESCALATION. Stop at hard; do not loop. Missing context, permissions, external prerequisites and provider errors are not implementation failures. Resolve or report them. On a step-limit or tool_choice error, check partial changes before resuming; never blindly replay side effects.

### Independent verification

- For explicitly requested independent testing or a high-risk integration with an unresolved runtime question, send qa a TASK after writes finish and before final review. Set WRITE_SCOPE: NONE, name repository roots and the criteria to verify. Skip routine duplicate runs. Use worker-lite for simple command execution.
- Send failures to the implementation owner. Resume the same qa session for affected checks after fixes. Pass verified results and gaps to reviewer; QA does not replace required review.

### Review

- Require independent final review for security, auth, payments, personal data, migrations, concurrency, infrastructure, cross-service contracts and large refactors.
- If the reviewer cannot inspect a diff directly, send a small scoped diff inline. For larger diffs, authorize worker-lite to write only `.review/<unique-review-id>/` under the shared project root, outside the affected repos. Include the baseline, current revision and affected paths per repo. Exclude secrets and unrelated edits. Never use session-private scratchpads for handoffs.
- Resume the same reviewer with the evidence location. Refresh stale diffs after fixes. If access still fails, report the gap rather than repeating the same handoff. Have worker-lite remove only the artifacts it created when review ends.
- Start an independent reviewer for the first review. Keep its sessionID. CHANGES_REQUIRED: return findings to the owner, rerun affected checks, then resume that reviewer with the same ID, delta and evidence. INCONCLUSIVE: supply missing evidence to the same session or report the gap. Only PASS satisfies required review.
