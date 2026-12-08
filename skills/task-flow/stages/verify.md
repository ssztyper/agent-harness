# Stage 5: verify

Write `EVIDENCE.md` from runs you made now, not from memory:

```
Built by: main session

## AC-01
Result: pass
Shown by: `log/test-run.txt`
Redgreen: `log/redgreen-AC-01.txt`

## Review
By: critic agent
Verdict: pass
```

- Save each run's output to a file under `tasks/<id>/log/` and cite it; a pass with no file is INCOMPLETE.
- A failing AC is written as `Result: fail` with its file; never left out.
- Review: someone other than the builder reads SPEC.md and EVIDENCE.md against the change (a fresh session, the
  `critic` agent from `factory/`, or a person) and writes `By:` and `Verdict: pass | fail | incomplete`. For
  `Kind: ui` the reviewer walks each state named in the spec. The gate fails a review by the builder.
- Run `node tools/flow-check.mjs tasks/<id> verify`. Only PASS means done. Report INCOMPLETE and FAIL as they are.
