# Stage 5: verify

Write `EVIDENCE.md`, one block per AC, from runs you made now, not from memory:

```
## AC-01
Result: pass
Shown by: `log/test-run.txt`
Redgreen: `log/redgreen-AC-01.txt`
```

- Save each run's output to a file under `tasks/<id>/log/` and cite it; a pass with no file is INCOMPLETE.
- A failing AC is written as `Result: fail` with its file; never left out.
- Run `node tools/flow-check.mjs tasks/<id> verify`. Only PASS means done. Report INCOMPLETE and FAIL as they are.
