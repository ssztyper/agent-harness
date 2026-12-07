# Stage 3: plan

Write `PLAN.md` as steps:

```
## Step 1: <title>
ACs: AC-01, AC-02
Edits: src/parse/**, test/parse.test.js
```

- Every AC has at least one step; every step names only ACs that exist.
- `Edits:` lists the only files the step may change (globs). Two steps that would change the same file are one step,
  or run one after the other; never two workers on one file.
- Order steps so each leaves the build green. A test step comes before or with its code step.

Then run `node tools/flow-check.mjs tasks/<id> plan`.
