# Stage 3: plan

Write `PLAN.md` as steps:

```
## Step 1: <title>
ACs: AC-01, AC-02
Edits: src/parse/**, test/parse.test.js
Test: test/parse.test.js
Wave: 1
Depends: none
```

- Every AC has at least one step; every step names only ACs that exist.
- `Edits:` lists the only files the step may change (globs); the boundary guard holds the step to them.
- `Test:` is the test file the step adds or changes, inside its `Edits`, or `none: <why>` (docs only, config only).
- `Wave:` steps of one wave may run at the same time as separate workers, so they must not share a file: the gate
  refuses two steps of one wave whose `Edits` may touch the same path. No wave means one step after another.
- `Depends:` steps this one needs finished first; they must be in an earlier wave. `implement --step N` refuses to
  start a step whose dependencies are not finished.
- Order so each wave leaves the build green. The first wave is often the interface and its tests; the last, the wiring.

Gate: `node tools/flow-check.mjs tasks/<id> plan`.
