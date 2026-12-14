# KEEP

Findings worth keeping across sessions, one line each with its source. `factory/agent.sh keep #<n>` appends the
Memories agent's suggestions here; a run record cites a line it used under "## Memories" (`tools/runs.mjs used`).

## Findings
- Run the suite through `tools/prepush.sh`, not `node --test` over every *.test.mjs: the red/green fixtures in `evals/fixtures/redgreen/` fail by design. (runs/2026-12-14-state-check-diagram-changelog.md)
- Commit before checking an old file version in a clone: `git checkout -- <file>` silently drops the uncommitted edit you meant to test. (runs/2026-12-14-state-check-diagram-changelog.md)
- A new hook, tool, schedule, skill or worker needs a README Components row, a place in the Architecture diagram and a CHANGELOG line in the same commit. (runs/2026-12-14-state-check-diagram-changelog.md)
