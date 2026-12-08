#!/bin/sh
# ./install.sh into (1) a fresh git project: wiring installed, every hook script present, each secret path ignored;
# (2) a project that already has hooks/ and .gitignore with only log/: nothing copied, exit 3, hook entries printed;
# (3) the same with --merge-by-hand: the rest installed, no settings.json written, the missing ignore lines added.
# In an installed project install.sh is not there: HARNESS_SRC names the harness checkout, or the case is incomplete.
src=${HARNESS_SRC:-.}
[ -f "$src/install.sh" ] || { echo "install.sh is not in this copy (an installed project; set HARNESS_SRC): nothing to check"; exit 3; }
d=$(mktemp -d)
mkdir -p "$d/fresh" "$d/old/hooks"
git -C "$d/fresh" init -q; git -C "$d/old" init -q
bash "$src/install.sh" "$d/fresh" > "$d/fresh.out"; echo "fresh exit=$?"
missing=0; [ -f "$d/fresh/.claude/settings.json" ] || { echo "fresh: no settings.json"; missing=1; }
for s in $(grep -oE 'CLAUDE_PROJECT_DIR[^/]*/[A-Za-z0-9_./-]+' "$d/fresh/.claude/settings.json" | sed 's|^[^/]*/||'); do
  [ -f "$d/fresh/$s" ] || { echo "fresh: settings point at missing $s"; missing=1; }
done
[ "$missing" = 0 ] && echo "fresh: every hook script present"
for f in app/vars.json .env .env.local workers/x/.dev.vars .mcp.json mcp.json tasks/harness-review/2026-01-01.md \
  tasks/T1/CONTRACT.md tasks/T1/log/a.txt log/autonomy.jsonl .claude/settings.local.json jobs/j/history.jsonl; do
  git -C "$d/fresh" check-ignore -q "$f" && echo "fresh ignores $f" || echo "fresh does NOT ignore $f"
done
git -C "$d/fresh" check-ignore -q .env.example && echo "fresh ignores .env.example" || echo "fresh keeps .env.example"
printf 'log/' > "$d/old/.gitignore"; printf '// mine\n' > "$d/old/hooks/mine.mjs"
bash "$src/install.sh" "$d/old" > "$d/old.out"; echo "old exit=$?"
grep -q 'guard wiring not installed' "$d/old.out" && echo "old: wiring refused"
grep -q 'outward-guard.mjs' "$d/old.out" && echo "old: hook entries printed"
[ -e "$d/old/tools" ] || [ -e "$d/old/.claude/settings.json" ] && echo "old: something copied" || echo "old: nothing copied"
bash "$src/install.sh" --merge-by-hand "$d/old" > "$d/merge.out"; echo "merge exit=$?"
[ -e "$d/old/.claude/settings.json" ] && echo "merge: settings.json written" || echo "merge: no settings.json"
[ -f "$d/old/tools/eval.mjs" ] && echo "merge: tools installed"
git -C "$d/old" check-ignore -q app/vars.json && echo "merge: ignore lines added to an existing .gitignore"
[ "$(grep -cx 'log/' "$d/old/.gitignore")" = 1 ] && echo "merge: log/ listed once"
rm -r "$d"
