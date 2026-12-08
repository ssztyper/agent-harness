# Stage 2: spec

`SPEC.md` has four parts. It stands alone: no references to task notes or chat, because it outlives them.

## Acceptance criteria
Lines `- AC-01: <one sentence a test can check>`.
- One behaviour per criterion; numbers, inputs and outputs named ("an empty list returns 0", not "handles edge cases").
- Ids are stable: never renumber; a dropped criterion keeps its id in a note, a new one takes the next id.
- Tag what must not happen: `[error]` (bad input, a dependency down), `[refuse]` (not allowed), `[limit]` (too big,
  too many, too slow).

## Interface
`Kind: ui | api | cli | job | lib | none`: who or what uses the change. For `ui`, `api`, `cli` and `job` the gate
needs at least one tagged criterion, because users and callers meet the failure path too. Then name the states:
- ui: empty, loading, error, success, and what the person sees and can do in each;
- api / cli: input shape, output shape, error codes or exit codes, what is idempotent;
- job: trigger, what it reads and writes, what happens on a rerun.

## Decisions
Lines `- D-01: <choice> because <reason> instead of <option not taken>`, or `- none`. Add `record: <path>` when a
human made the choice and a later agent must not undo it (write it with the `decision-record` skill); the gate checks
the file exists.

## Risks
Lines `- R-01: <what could go wrong> → AC-03`: every risk is covered by a criterion that tests it. A risk no criterion
can cover is a question for the human, not a line here.

Gate: `node tools/flow-check.mjs tasks/<id> spec`.
