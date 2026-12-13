# Stage 0: ready

A short note becomes a task an agent can finish alone, with nobody to ask. Start from `templates/task-flow/TASK.md`:

```
# Refund totals per day
Goal: the daily report shows refunds as their own column; a day with no refunds shows 0. Assumed: amounts in euro.
Edits: src/report/**, test/report.test.js
Priority: normal
Verify: npm test -- report
Open: Should partial refunds count?
Answer: Yes, by their amount.
```

- Infer only what the repo shows: file layout, test command, naming, how a similar feature was done. Write each
  inference you rely on into the Goal as `Assumed: ...`, so the human can veto it in one read.
- Ask what only the human knows: who it is for, which cases count, numbers (limits, times), what must not change.
  A guess there is a rework later.
- Ask every question in one batch as `Open:` lines, then stop; the gate stays INCOMPLETE until each has an `Answer:`.
- `Edits:` the only files the task may change, relative to the repo; the queue keeps tasks with overlapping globs apart.
  Every Edits line counts; a placeholder (TBD, none), `**` alone, `..`, an absolute path, `~` or `$VAR` fails.
- `Verify:` (optional, one line): the one command that checks the task; `queue done` runs it for the receipt.
- One `Goal:`, `Priority:` and `Verify:` each. Lines inside HTML comments or fenced code are not fields.
- No vague words: the gate fails "various", "properly", "etc", "many", "simple", "fast" with no number and unit and the like, and prints a
  `Fix:` for each. Name the cases and give the numbers instead.

Gate: `node tools/flow-check.mjs tasks/<id> ready`.
