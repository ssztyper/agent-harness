#!/usr/bin/env bash
# Copy the harness into a project: hooks, tools, workers, schedules, evals, templates, the gated-contract,
# decision-record and task-flow skills, hook settings and a CLAUDE.md template. Never overwrites an existing file; prints what it skipped.
# usage: ./install.sh [--merge-by-hand] <project dir>
# The guard wiring is all or nothing: .claude/settings.json points hooks at scripts (hooks/*.mjs, factory/*.mjs), and a
# settings file that names a script this run did not install is a guard that fails or runs someone else's code. So when
# the project already has .claude/settings.json or any of those scripts or their folders, nothing is copied: it prints
# the hook entries to merge by hand and exits 3. With --merge-by-hand it installs everything else, never the settings
# file, and prints the same entries. Exit 0 installed, 2 bad input, 3 wiring left for a hand merge without --merge-by-hand.
set -euo pipefail
src=$(cd "$(dirname "$0")" && pwd)
merge=0; [ "${1:-}" = --merge-by-hand ] && { merge=1; shift; }
dst=${1:?usage: ./install.sh [--merge-by-hand] <project dir>}
[ -d "$dst" ] || { echo "$dst does not exist"; exit 2; }
copy() { if [ -e "$dst/$2" ]; then echo "skip  $2 (exists)"; else mkdir -p "$(dirname "$dst/$2")"; cp -R "$src/$1" "$dst/$2"; echo "add   $2"; fi; }

# The scripts the hook settings run, and what in the project would keep this run from installing them as they are.
settings=.claude/settings.json
scripts=$(node -e '
  const { hooks } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const cmds = Object.values(hooks).flat().flatMap((m) => m.hooks ?? []).map((h) => h.command ?? "");
  console.log([...new Set(cmds.flatMap((c) => [...c.matchAll(/\$\{?CLAUDE_PROJECT_DIR\}?"?\/([\w.\/-]+)/g)].map((m) => m[1])))].sort().join("\n"));
' "$src/$settings")
[ -n "$scripts" ] || { echo "cannot read the hook scripts from $src/$settings"; exit 2; }
conflicts=""
[ -e "$dst/$settings" ] && conflicts="$conflicts $settings"
for s in $scripts; do
  top=${s%%/*}
  if [ -e "$dst/$s" ]; then conflicts="$conflicts $s"; elif [ -e "$dst/$top" ]; then conflicts="$conflicts $top/"; fi
done
conflicts=$(printf '%s\n' $conflicts | sort -u | tr '\n' ' ')

if [ -n "${conflicts// /}" ]; then
  echo "guard wiring not installed: $dst already has: $conflicts"
  echo "Merge these hook entries into $dst/$settings by hand (each runs a script that must exist at that path):"
  node -e 'console.log(JSON.stringify({ hooks: JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).hooks }, null, 2))' "$src/$settings"
  echo "Scripts they run (copy each from $src, or point the entry at your own): $(echo $scripts)"
  if [ "$merge" = 0 ]; then echo "nothing copied; rerun with --merge-by-hand to install the rest without $settings"; exit 3; fi
fi

for d in hooks tools workers schedules evals templates factory; do copy "$d" "$d"; done
for s in gated-contract decision-record task-flow; do copy "skills/$s" ".claude/skills/$s"; done
if [ -z "${conflicts// /}" ]; then
  copy "$settings" "$settings"
  for s in $scripts; do [ -f "$dst/$s" ] || { echo "error: $settings points at $s, which was not installed"; rm -f "$dst/$settings"; exit 3; }; done
fi
copy templates/CLAUDE.md CLAUDE.md

# Never in git: keys, receipts, logs, task working data. Each line is added on its own when it is missing.
touch "$dst/.gitignore"
[ -s "$dst/.gitignore" ] && [ -n "$(tail -c1 "$dst/.gitignore")" ] && echo >> "$dst/.gitignore"
for line in 'log/' 'tasks/*/CONTRACT.md' 'tasks/*/log/' 'tasks/*/.recheck/' 'tasks/harness-review/' '**/RESULT.json' \
  '**/mcp.json' '.mcp.json' '**/vars.json' '.env' '.env.*' '!.env.example' '**/.dev.vars' '.claude/settings.local.json' \
  'jobs/*/history.jsonl' '.worktrees/'; do
  grep -qxF -- "$line" "$dst/.gitignore" || { printf '%s\n' "$line" >> "$dst/.gitignore"; echo "ignore $line"; }
done
echo "done: fill the TODO lines in CLAUDE.md, then run: node tools/eval.mjs evals/harness.jsonl"
