# Stage 2: spec

Write `SPEC.md`: acceptance criteria as lines `- AC-01: <one sentence a test can check>`.
- One behaviour per criterion; numbers, inputs and outputs named ("an empty list returns 0", not "handles edge cases").
- Ids are stable: never renumber; a dropped criterion keeps its id struck out in a note, and a new one takes the next id.
- Add what must NOT happen as its own criterion when it matters (a refusal, a limit).
- The spec does not cite task notes or chat; it stands alone, because it outlives them.

Then run `node tools/flow-check.mjs tasks/<id> spec`.
