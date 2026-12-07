# Stage 4: implement

For each step in order:
1. `node tools/flow-check.mjs tasks/<id> implement --step N`: activates the step's edit boundary.
2. Write the test for the step's ACs first, then the code. For a bug fix, prove the test with
   `node tools/redgreen.mjs --base <base> --fix <fixed> --test <test> > tasks/<id>/log/redgreen-AC-NN.txt`.
3. An edit refused by the boundary guard means the plan was wrong: change PLAN.md, run the plan gate, activate again.
   Do not work around the guard.
4. A worker given one step gets `WORKER_BOUNDARY=<that step's globs>` in its environment and only that step's ACs.

After the last step: `node tools/flow-check.mjs tasks/<id> implement --done`.
