# Changelog

What changed for someone who uses the harness, newest first. One line per change, the commit or merge in
brackets. Git has no version tags yet; dates group the work. Add your line under **Unreleased** in the same commit
as the change.

## Unreleased

- Run records are on in this repo: `runs/` holds one handoff per session that changes files, and `KEEP.md` holds the
  findings worth keeping; `hooks/runs-stop.mjs` now asks for a record once per session.
- This changelog.
- README: the architecture diagram shows the whole harness (hooks by event, task flow and queue, workers, factory,
  tools for agents you build, evidence); Components lists every tool. [a57f5d5]

## 2026-12-13: queue-and-review loop (stage 1)

- `tools/queue.mjs`: many short tasks go draft → ready → started → review, each in its own worktree and branch;
  only a person at a terminal accepts, sends back or blocks. `docs/queue.md` has the status and day diagrams.
  [7b2edf4, 1255bc0, e5559a8]
- `tools/flow-check.mjs ready`: a short TASK.md is agent-ready only with a title, a Goal, Edits globs, answered Open
  lines and no vague words. [32e1bb3]
- `tools/task-file.mjs`: one TASK.md parser for the ready gate, the queue and the review card. [5220a64]
- `tools/verify-run.mjs`: a verify receipt bound to the exact tree, its source and the process group.
  [efbd515, c6c912b, 7640fc9]
- `tools/review-card.mjs`: one review page per task; a task that is not ready never reaches the owner.
  [af87305, e87f835]
- Sealed cases: an unwalled run is never key 1; CI must have the OS wall. [420a2c8, 305c9c3]
- 49 stage-1 cases joined `evals/harness.jsonl`, so CI runs them. [571a800]

## 2026-12-10 – 2026-12-11: scoped evals, run records, Codex, skill lock, ticket claims

- `tools/eval.mjs --since <ref>` runs only the cases a change can reach (`tools/eval-scope.mjs`). [9bd596a, 3552c66]
- Run records (`tools/runs.mjs`, `hooks/runs-stop.mjs`) with counts of how often each `KEEP.md` finding is used.
  [9bd596a]
- `hooks/adapt.mjs`: Codex runs the same core hooks; `hooks/after-edit.mjs` hands lint findings back as context.
  [b4fe3f8]
- `tools/skill-lock.mjs` and `hooks/skill-gate.mjs`: skills from outside stay pinned, with local overrides. [d114733]
- `tools/claim.mjs`: ticket claims with capped tries, QA by someone else and tiered automerge. [d114733]

## 2026-12-07 – 2026-12-08: task-flow and hardening

- `skills/task-flow/`: story → spec → plan → implement → verify, a code gate between stages, edits bounded per step
  (`hooks/boundary-guard.mjs`). [3a70cda, 00dff36]
- `hooks/outward-guard.mjs` lexes commands and sees through wrappers; it judges MCP tools and WebFetch too. [04ac100]
- `hooks/protect-guard.mjs`: the guards, evals, checker scripts and CI definitions protect themselves; every guard
  fails closed. [9251d19, 4a421ec, d4b4ba5]
- `tools/mutate.mjs`: mutation tests for the guards, in their own CI job. [e4c95bd, fea1413]
- Approvals tied to the act, the policy revision and a time limit; a person or the real phone grants them.
  [e4c95bd, 29e7e5d]
- `tools/outbox.mjs`: safe outputs with a quota per kind and run. [d204d90]
- `tools/doc-check.mjs` (word budget, no dead paths) and `tools/prepush.sh` (what CI will see). [e87ef40, b0ef5ce]
- `tools/context-audit.mjs`: what Main loads before the first word. [2ebddee, b9d3503]
- Factory: glossary trainer with caps in code; ambient jobs started by events. [1f87844, 9363c13]
- Security fixes across `bound-fetch`, phone workers, sealed cases, lab, install and CI (actions pinned to SHAs).
  [7766b83, dad625e, 077d64c, 414b204, bdff039, 687ca37]
- `EVAL_SHELL`: evals run under dash as well. [2a7d422]

## 2026-11-16 – 2026-12-01: factory and phone workers

- `factory/`: `/split`, `/lab`, `/agent` with a Critic and a Memories agent, lab climb. [8de6eca, e70c6af]
- Domain Agents woken by a path hook, checked by scenarios with a judge model. [962ce71, 13e3ffe, 734561d]
- Events with identity and hooks; sealed cases, two keys, lab suggest. [7ad1d26, b4f77db]
- `workers/phone/`: delegate to an always-on box and decide from the phone. [0cbd9bf]
- `templates/ROLE.md`: roles read fresh facts at every start. [21fc071]
- Weekly review: a failed model run never becomes the proposal. [34f19cc]

## 0.1.0 (2026-11-16)

- First release: the outward guard, the gated-contract skill, the recheck Stop hook, evals for the harness, the CI
  worker and the weekly review. [65f7a37, 17642b8]
