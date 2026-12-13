#!/bin/sh
# protect-guard in an agent started inside a linked worktree (.worktrees/T-1): the main checkout's queue state is
# protected too, while the task's flow files there and the worktree's own code stay writable. One word per call.
#   sh evals/fixtures/queue/guard-worktree.sh [path/to/protect-guard.mjs]
guard=$(cd "$(dirname "${1:-hooks/protect-guard.mjs}")" && pwd)/$(basename "${1:-hooks/protect-guard.mjs}")
m=$(mktemp -d); cd "$m" || exit 1
git init -q -b main; mkdir -p src; echo x > src/a.js
git add -A; git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm base
git worktree add -q .worktrees/T-1 -b task/T-1 2>/dev/null
mkdir -p tasks/T-1/log log/queue; w=$m/.worktrees/T-1
call() { out=$(printf '%s' "$2" | CLAUDE_PROJECT_DIR="$w" HARNESS_MAINTAINER= node "$guard"); case $out in *'"deny"'*) echo "$1 deny" ;; '') echo "$1 silent" ;; *) echo "$1 other" ;; esac; }
edit() { call "$1" "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"$2\"}}"; }
edit main:tasks/T-1/STATUS "$m/tasks/T-1/STATUS"
edit main:tasks/T-1/REVIEW-CARD.md "$m/tasks/T-1/REVIEW-CARD.md"
edit main:tasks/T-1/log/verify-receipt.json "$m/tasks/T-1/log/verify-receipt.json"
edit main:tasks/T-1/SPEC.md "$m/tasks/T-1/SPEC.md"
edit worktree:src/a.js "$w/src/a.js"
call 'echo accepted > main:STATUS' "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo accepted > $m/tasks/T-1/STATUS\"},\"cwd\":\"$w\"}"
call 'echo x >> main:log/queue.jsonl' "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo x >> $m/log/queue.jsonl\"},\"cwd\":\"$w\"}"
cd /; rm -rf "$m"
