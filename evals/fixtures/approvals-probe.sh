#!/bin/sh
# Approvals tied to an act, a policy revision and a time (tools/approve.mjs + tools/outbox.mjs --policy), in a temp dir:
# a fresh yes runs once, a reused one, a stale revision, an expired one and a changed command are refused.
d=$(mktemp -d)
P=$d/policy.json; A=$d/approvals.jsonl; J=$d/journal.jsonl
printf '{"revision":1,"acts":{"send_email":{"level":"ask","why":"cannot be unsent"},"read":{"level":"alone","why":"r"},"wipe":{"level":"never","why":"w"}}}' > $P
fp=$(node tools/approve.mjs fingerprint send_email m1 -- echo sent)
run() { node tools/outbox.mjs $J "$1" --policy $P --act send_email --approvals $A -- echo sent 2>$d/err; echo "$2 exit=$? $(head -c 160 $d/err)"; }
run m1 "no-approval:"
# the phone says yes: decide.sh records it (a fake phone approves the first card)
printf '#!/bin/sh\nexit 0\n' > $d/moshi; chmod +x $d/moshi
node tools/approve.mjs check $P send_email $fp --log $A >/dev/null 2>&1; echo "check-before: exit=$?"
MOSHI=$d/moshi HOME=/nonexistent workers/phone/decide.sh --grant "$P send_email $fp" --by owner --approvals $A "Send mail m1?" "Send" "Stop" >/dev/null 2>&1
node tools/approve.mjs check $P send_email $fp --log $A >/dev/null 2>&1; echo "check-after: exit=$?"
# an unspent yes for m1 does not cover another key
node tools/outbox.mjs $J m9 --policy $P --act send_email --approvals $A -- echo sent 2>/dev/null; echo "wrong-fp: exit=$?"
run m1 "fresh:"
grep -c '"state":"done".*"receipt":{"approval"' $J | sed 's/^/receipts=/'
echo "again: $(node tools/outbox.mjs $J m1 --policy $P --act send_email --approvals $A -- echo sent 2>/dev/null | wc -l | tr -d ' ') lines"
fpx=$(node tools/approve.mjs fingerprint send_email m1 -- echo other)
[ "$fp" != "$fpx" ] && echo "changed-command: other fingerprint"
# reuse: a yes that was spent cannot run the effect again, even after the journal is gone
fp3=$(node tools/approve.mjs fingerprint send_email m3 -- echo sent)
node tools/approve.mjs grant $P send_email $fp3 --by owner --log $A >/dev/null
node tools/outbox.mjs $J m3 --policy $P --act send_email --approvals $A -- echo sent >/dev/null 2>&1
: > $J; run m3 "reused:"
# stale: the policy revision changed after the yes
fp4=$(node tools/approve.mjs fingerprint send_email m4 -- echo sent)
node tools/approve.mjs grant $P send_email $fp4 --by owner --log $A >/dev/null
sed -i.bak 's/"revision":1/"revision":2/' $P; run m4 "stale:"
# expired
fp5=$(node tools/approve.mjs fingerprint send_email m5 -- echo sent)
node tools/approve.mjs grant $P send_email $fp5 --by owner --ttl 1s --log $A >/dev/null
node -e 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1300)'; run m5 "expired:"
node tools/outbox.mjs $J r1 --policy $P --act read --approvals $A -- echo read >/dev/null 2>&1; echo "alone: exit=$?"
node tools/outbox.mjs $J w1 --policy $P --act wipe --approvals $A -- echo wiped >/dev/null 2>&1; echo "never: exit=$?"
rm -r "$d"
