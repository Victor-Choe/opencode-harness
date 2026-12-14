## ESCALATION <same id> → worker | worker-hard

Send the original TASK fields once, preserving write limits, read-only paths and AC IDs. Add only new information:

- FAILURE: <expected vs actual, reproduction steps and key error evidence>
- ATTEMPTS: <prior owner, approach and outcome for each attempt made>
- CURRENT_STATE: <original baseline, partial changes, remaining work and relevant paths>
- NEEDED: <specific diagnosis or resolution requested>

Return RESULT against the original criteria, preserving the original baseline and accounting for prior changes.
