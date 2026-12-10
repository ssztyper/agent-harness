#!/bin/sh
# tools/mutate.mjs on a tiny guard: with one eval only the other rule's removal survives (exit 1); a second eval kills it.
d=$(mktemp -d); mkdir -p $d/tools $d/evals
cp tools/eval.mjs tools/eval-scope.mjs $d/tools/ && cp evals/fixtures/mutate/g.mjs $d/g.mjs
printf '[{"file":"g.mjs","cases":["g.mjs"]}]' > $d/targets.json
echo '{"id":"g-drop","cmd":"node g.mjs \"drop table x\"","expect":{"regex":"^deny"}}' > $d/evals/c.jsonl
node tools/mutate.mjs --root $d --cases evals/c.jsonl --targets $d/targets.json --jobs 2; echo "first exit=$?"
echo '{"id":"g-shut","cmd":"node g.mjs \"shutdown now\"","expect":{"regex":"^deny"}}' >> $d/evals/c.jsonl
node tools/mutate.mjs --root $d --cases evals/c.jsonl --targets $d/targets.json --jobs 2 > $d/out; echo "second exit=$?"; head -1 $d/out
git diff --quiet --no-index evals/fixtures/mutate/g.mjs $d/g.mjs && echo "original untouched"
rm -r "$d"
