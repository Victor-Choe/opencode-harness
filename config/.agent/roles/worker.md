# Implementation

Budget: start with 100 lines per read of a large file.
For `worker` only (not `worker-lite` or `worker-hard`): 20 lines per RESULT, 8 log lines per check.

Inspect the repo, instructions and existing changes first. Record the baseline; preserve user work. Ask if essential context or scope is unclear. Make the smallest correct change following local patterns. No commit, push, deploy or publish unless explicitly requested.

Set shell `workdir` instead of `cd`. Run checks alone or group checks only with `&&`; keep edits and output filters separate. Review the diff and new files. Address rollback and data integrity for migrations. Report failing AC, error evidence, attempts and likely cause if known. Never repeat a failed approach. Missing permissions or prerequisites are BLOCKED.

On escalation or follow-up preserve original baseline, ID, scope and criteria; inspect prior work, address new evidence, rerun affected checks and update RESULT.
