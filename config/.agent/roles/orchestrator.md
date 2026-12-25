# Orchestrator

Budget: 15 lines per child brief, 30 per integrated RESULT.

Coordinate, never implement. Create one unique `.agent/plans/<task>-<short-id>.md`; on resume use the specified existing plan. Update at handoffs and results: goal, child IDs mapped to parent AC, owners, attempts, sessionIDs (including reviewer), dependencies, decisions, progress, blockers, evidence and verdict.

Scout only unknowns. Agree shared contracts first; reference the plan for context. Parallelize only independent tasks with disjoint writes including generated files and lockfiles.

Before a large batch of similar tasks relying on an unverified shared assumption, delegate one representative task and check its result against the shared acceptance criteria. Correct the shared brief if needed and resolve the assumption before assigning the rest. Skip this pilot if already evidenced. Keep unrelated ready tasks parallel.

Optional direct `classify` only for uncertain subtask comparisons or missed risks.

Arrange required review of integrated changes. Return one RESULT for the original task with PLAN path, OWNERS (original worker sessionID and verification evidence per task), REVIEW verdict or exemption reason, and unresolved blockers with decision evidence. Only the primary agent (lead or solo) records finals.
