#!/usr/bin/env bash
# Run a long command as one live row in the Moshi inbox (start → updates → end), instead of many pushes.
# The phone gets only the title, the elapsed time, the line count and the exit code, never an output line: output can
# hold a key, a path or a customer's data, and the phone's inbox is another service. The output stays in this terminal.
# usage: workers/phone/job.sh "<title>" <command...>    e.g. workers/phone/job.sh "Lab: critic" node scripts/lab.mjs test critic
set -uo pipefail
[ -x "$HOME/.local/bin/moshi-hook" ] && MOSHI=${MOSHI:-$HOME/.local/bin/moshi-hook}  # a user-owned copy can update itself
title=${1:?title}; shift
moshi() { "${MOSHI:-moshi-hook}" "$@" >/dev/null 2>&1; }
id=$("${MOSHI:-moshi-hook}" job start --source job "$title" 2>/dev/null || true)
start=$(date +%s); count=$(mktemp)
"$@" 2>&1 | {
  n=0; last=$start
  while IFS= read -r line; do
    printf '%s\n' "$line"
    n=$((n + 1)); now=$(date +%s)
    # at most one update per 10 s: counts only
    if [ -n "$id" ] && [ $((now - last)) -ge 10 ]; then last=$now; moshi job update "$id" --message "$n lines, $((now - start))s"; fi
  done
  echo "$n" > "$count"
}
rc=${PIPESTATUS[0]}
lines=$(cat "$count" 2>/dev/null || echo 0); rm -f "$count"
elapsed=$(( $(date +%s) - start ))
if [ -n "$id" ]; then
  moshi job update "$id" --message "exit $rc · ${elapsed}s · $lines lines"
  if [ "$rc" -eq 0 ]; then moshi job end "$id"; else moshi job end "$id" --error; fi
fi
echo "job '$title' finished: exit $rc in ${elapsed}s, $lines lines"
exit "$rc"
