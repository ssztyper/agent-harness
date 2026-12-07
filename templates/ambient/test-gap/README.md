# test-gap: an ambient job after each commit

Started by an event, not by a person: `node factory/ambient.mjs install-hook --repo <dir> --job test-gap` copies this
folder to `jobs/test-gap/` and writes a `post-commit` hook. Each commit becomes one `git commit.created` event; code
lists the changed source files with no test changed beside them (`fetch.sh`); when there are none, the run ends with
no model call. Otherwise one model step on a small model writes `## Gaps` and `## Suggested tests`, code checks the
shape, and the report goes out through `hooks.json` (alerts by default; change a response to `approval` or `run`).
A daily spend cap (`budgetUsd`) holds in code. Every run is one line in `log/ambient.jsonl` with `started_by`.
