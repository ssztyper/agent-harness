#!/bin/sh
# workers/ci-worker/run.sh offline: a stub gh and a local bare repo as GitHub. A pre-receive hook logs every push, the
# stub logs every gh call, and the stub lists a newer run of another commit first, so only a pick by head SHA finds
# the right run. Prints what happened in order, then the repo's state after the run; then the same with a token
# command that prints nothing.
set -u
here=$(cd "$(dirname "$0")" && pwd); root=$(pwd); d=$(mktemp -d)
export LOG="$d/log" BARE="$d/remote.git"
git init -q --bare -b main "$BARE"
git clone -q "$BARE" "$d/seed" 2>/dev/null
git -C "$d/seed" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init && git -C "$d/seed" push -q origin HEAD:main
printf '#!/bin/sh\nwhile read -r old new ref; do echo "push $ref" >> "%s"; done\n' "$LOG" > "$BARE/hooks/pre-receive"; chmod +x "$BARE/hooks/pre-receive"
mkdir -p "$d/bin"
cat > "$d/bin/gh" <<'EOF'
#!/bin/sh
case "$1 $2" in
  "repo view") echo PRIVATE ;;
  "repo clone") git clone -q "$BARE" "$4" ;;
  "secret set") v=$(cat); echo "secret set $3 length ${#v}" >> "$LOG"; [ -n "$v" ] || exit 1 ;;
  "secret delete") echo "secret delete $3" >> "$LOG" ;;
  "workflow run") echo "workflow run $*" >> "$LOG" ;;
  "run list")
    want=$(printf '%s' "$*" | sed -n 's/.*headSha == "\([0-9a-f]*\)".*/\1/p')
    branch=$(printf '%s' "$*" | sed -n 's/.* -b \([^ ]*\).*/\1/p')
    have=$(git --git-dir="$BARE" rev-parse "refs/heads/$branch" 2>/dev/null)
    if [ -n "$want" ] && [ "$want" = "$have" ]; then echo 111; elif [ -z "$want" ]; then echo 999; fi ;;
  "run watch") echo "run watch $3" >> "$LOG" ;;
  "run download") mkdir -p "$9"; echo '{}' > "$9/RESULT.json"; echo "run download $3" >> "$LOG" ;;
  "run delete") echo "run delete $3" >> "$LOG" ;;
  *) echo "gh $*" >> "$LOG" ;;
esac
EOF
chmod +x "$d/bin/gh"
printf 'Do the task.\n' > "$d/BRIEF-x.md"
export PATH="$d/bin:$PATH" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
echo 'https://mcp.example.invalid/k' | CLAUDE_TOKEN_CMD='echo tok-123' bash "$root/workers/ci-worker/run.sh" o/r "$d/BRIEF-x.md" "$d/out" > "$d/run.out" 2>&1
echo "run exit=$?"
echo '# log'; cat "$LOG"
echo '# after'
git --git-dir="$BARE" ls-tree -r --name-only main | sed 's/^/main has /'
git --git-dir="$BARE" for-each-ref --format='branch left %(refname:short)' refs/heads/ci-worker
[ -f "$d/out/RESULT.json" ] && echo "result downloaded"
: > "$LOG"
echo 'https://mcp.example.invalid/k' | CLAUDE_TOKEN_CMD='true' bash "$root/workers/ci-worker/run.sh" o/r "$d/BRIEF-x.md" "$d/out2" > "$d/run2.out" 2>&1
echo "empty token exit=$?"
grep -c '^push' "$LOG" | sed 's/^/pushes with empty token: /'
rm -rf "$d"
