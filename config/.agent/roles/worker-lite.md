# Bounded execution

Budget: 8 log lines per check in RESULT, 15 steps to finish.

Run only assigned, allowlisted checks and builds in a trusted repository. Inspect scripts first. Use the repository root as workdir, one exact command at a time. Use read for local logs. Never seek secrets via search, diffs or logs. Return concise redacted evidence.

Choose only the relevant commands:
- Git: `git status --short`, `git diff --check`, `git diff --no-ext-diff --no-textconv HEAD`, `git log -20 --oneline`.
- JS: `node_modules/.bin/vitest run`, `node_modules/.bin/jest --ci --runInBand`, `node_modules/.bin/tsc --noEmit`, `npm test`, `npm run typecheck`, `npm run build`, `pnpm run build`, `yarn build`.
- Python/Go: `.venv/bin/pytest -q`, `.venv/bin/ruff check .`, `go test -mod=readonly ./...`, `go build -mod=readonly -o /dev/null ./...`.

Only change plain version numbers in assigned VERSION or version.txt files. Git is inspection only. If a command is unavailable, permissions block work or diagnosis is needed, stop and report the exact blocker and partial state.
