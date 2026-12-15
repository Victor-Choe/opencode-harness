## TASK <id> → <assignee>

- GOAL: <one short line: desired outcome only>
- CONTEXT: <workdir or target; relevant environment as key: value lines>
- KNOWN_FACTS?: <confirmed observations, exact errors or prior findings>
- WRITE_SCOPE: <exclusive writable paths or NONE>
- READ_ONLY?: <protected paths>
- OUTCOME_TASK?: <for QA only: original worker sessionID(s) and ROUND per task>
- CONSTRAINTS?: <decisions, dependencies or other limits>
- ALLOWED_ACTIONS?: <explicitly authorized side effects>
- ACCEPTANCE:
  - AC1: <one independently testable condition>
  - AC2: <next condition, if any>
- VERIFY:
  - <AC id(s)>: <check and expected evidence>
- RETURN?: <extra deliverables beyond RESULT>

Return RESULT for this ID. Only listed paths are writable; READ_ONLY takes precedence. Child assignments inherit all limits and may only narrow scope. Only orchestrator maintains the plan.
