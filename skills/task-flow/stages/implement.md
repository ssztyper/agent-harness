# Stage 4: implement

For each step, wave by wave:
1. `node tools/flow-check.mjs tasks/<id> implement --step N`: activates the step's edit boundary; refused while a
   dependency is unfinished.
2. Write the step's test first, then the code. For a bug fix, prove the test with
   `node tools/redgreen.mjs --base <base> --fix <fixed> --test <test> > tasks/<id>/log/redgreen-AC-NN.txt`.
3. An edit refused by the boundary guard means the plan was wrong: change PLAN.md, run the plan gate, activate again.
   Do not work around the guard.
4. `node tools/flow-check.mjs tasks/<id> implement --done`: marks the step finished and clears the boundary.

Steps of one wave can go to parallel workers: each gets `WORKER_BOUNDARY=<its Edits>` in its environment, only its
ACs, and never reverts another worker's edits. Main merges and runs the full test suite after each wave.
