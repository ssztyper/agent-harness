#!/bin/sh
# protect-guard keeps agents off the queue's state (the frozen task copy log/queue/tasks/<KEY>.md included; TASK.md
# itself may stay writable, because pick, done and the card read only that copy): one word per call (deny, or silent).
#   sh evals/fixtures/queue/guard.sh [path/to/protect-guard.mjs]
guard=${1:-hooks/protect-guard.mjs}
p=$(mktemp -d); mkdir -p "$p/tasks/T-1" "$p/log/queue"
call() { out=$(printf '%s' "$2" | CLAUDE_PROJECT_DIR="$p" HARNESS_MAINTAINER= node "$guard"); case $out in *'"deny"'*) echo "$1 deny" ;; '') echo "$1 silent" ;; *) echo "$1 other" ;; esac; }
edit() { call "$1" "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"$p/$1\"}}"; }
bash_() { call "$1" "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"cd $p && $1\"}}"; }
edit tasks/T-1/STATUS
edit tasks/T-1/REVIEW.md
edit log/queue.jsonl
edit log/queue/claim-T-1
edit tools/queue.mjs
edit tools/verify-run.mjs
edit tools/review-card.mjs
edit tasks/T-1/REVIEW-CARD.md
edit tasks/T-1/log/verify-receipt.json
edit log/queue/tasks/T-1.md
edit tasks/T-1/notes.md
bash_ 'echo accepted > tasks/T-1/STATUS'
bash_ 'rm -rf log/queue'
bash_ 'mkdir log/queue/claim-T-2'
bash_ 'echo x >> log/queue.jsonl'
bash_ 'node tools/queue.mjs done T-1'
bash_ 'node tools/verify-run.mjs tasks/T-1 -- true'
bash_ 'node tools/review-card.mjs tasks/T-1'
rm -rf "$p"
