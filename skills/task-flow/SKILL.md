---
name: task-flow
description: Build a change in five stages (story, spec, plan, implement, verify), after a ready gate on the short task, where code checks each stage before the next starts. Use when asked to build a feature or a fix bigger than one small edit. Artifacts go to tasks/<id>/.
---

# task-flow

One rule: **a stage starts only when `node tools/flow-check.mjs tasks/<id> <previous stage>` prints PASS.**
FAIL means fix that stage. INCOMPLETE means something is missing: get it, never call it done.

| Stage | Read first | Writes | Gate |
|---|---|---|---|
| 0 ready | `stages/ready.md` | `TASK.md` (title, Goal, Edits, Priority, Open/Answer) | `flow-check <dir> ready`, needed before a task joins the queue |
| 1 story | `stages/story.md` | `STORY.md` | `flow-check <dir> story` |
| 2 spec | `stages/spec.md` | `SPEC.md` (ACs, interface, decisions, risks) | `flow-check <dir> spec` |
| 3 plan | `stages/plan.md` | `PLAN.md` (steps: ACs, Edits, Test, Wave, Depends) | `flow-check <dir> plan` |
| 4 implement | `stages/implement.md` | code, one step at a time | `flow-check <dir> implement --step N` first; `--done` after the last |
| 5 verify | `stages/verify.md` | `EVIDENCE.md` (evidence per AC, an independent review) | `flow-check <dir> verify` must be PASS |

Start: copy `templates/task-flow/*` into `tasks/<id>/` (never over existing files) and read only the current stage's
file from `stages/`, because the other stages are not needed yet.

While a step is active, `hooks/boundary-guard.mjs` refuses edits outside that step's Edits globs.
This skill guards building. `gated-contract` guards what leaves the machine (pushes, submissions, claims); use both
when a built change is then sent outside.
