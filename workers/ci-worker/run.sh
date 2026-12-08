#!/usr/bin/env bash
# Runs one headless Claude worker in GitHub Actions (another network), waits, brings the result home, cleans up.
# usage: pbpaste | workers/ci-worker/run.sh <repo owner/name> <brief.md> <out dir> [extra files...]
#   stdin: the worker's MCP URL (it is a key: never an argument, never echoed).
# The repo must be private. Secrets: CLAUDE_CODE_OAUTH_TOKEN (from $CLAUDE_TOKEN_CMD, e.g. a command that prints
#   it on your always-on box) and MCP_URL.
# worker.yml goes to the default branch only when it changed (workflow_dispatch needs it there); the brief and the
# extra files go to a short-lived branch, and the run is the one whose head is that branch's commit.
# After the run it deletes both secrets, the branch, the run and its artifact, so nothing sensitive stays on GitHub.
# Every step that GitHub sees goes through the outward guard hook, so the human approves each one.
set -euo pipefail
repo=$1 brief=$2 out=$3; shift 3
here=$(cd "$(dirname "$0")" && pwd)
url=$(cat); [[ $url =~ ^https://[^[:space:]]+$ ]] || { echo "MCP URL on stdin does not look like a URL (${#url} chars)"; exit 2; }
# Everything that can fail without touching GitHub is checked before anything is pushed.
[[ -n ${CLAUDE_TOKEN_CMD:-} ]] || { echo "set CLAUDE_TOKEN_CMD to a command that prints the Claude token"; exit 2; }
[[ -f $brief ]] || { echo "brief $brief not found"; exit 2; }
[[ $(gh repo view "$repo" --json visibility -q .visibility 2>/dev/null) == PRIVATE ]] || { echo "$repo is missing or not private"; exit 2; }
work=$(mktemp -d) branch="ci-worker/$(date +%Y%m%d-%H%M%S)-$$" pushed=0
cleanup() {
  gh secret delete MCP_URL -R "$repo" >/dev/null 2>&1 || true  # already gone after a normal run
  gh secret delete CLAUDE_CODE_OAUTH_TOKEN -R "$repo" >/dev/null 2>&1 || true
  [ "$pushed" = 1 ] && { git -C "$work" push -q origin --delete "$branch" >/dev/null 2>&1 || echo "branch $branch not deleted: delete it by hand"; }
  rm -rf "$work"
}
trap cleanup EXIT  # secrets and the brief's branch are deleted even when the run fails half way
gh repo clone "$repo" "$work" -- -q
# The token goes from its command straight into the secret: an empty answer stops the run before any push.
sh -c "$CLAUDE_TOKEN_CMD" | { IFS= read -r t || [ -n "$t" ]; [ -n "$t" ] || { echo "CLAUDE_TOKEN_CMD printed nothing" >&2; exit 1; }; printf %s "$t"; } \
  | gh secret set CLAUDE_CODE_OAUTH_TOKEN -R "$repo"
printf %s "$url" | gh secret set MCP_URL -R "$repo"
mkdir -p "$work/.github/workflows"
if ! cmp -s "$here/worker.yml" "$work/.github/workflows/worker.yml"; then
  cp "$here/worker.yml" "$work/.github/workflows/worker.yml"
  git -C "$work" add .github/workflows/worker.yml && git -C "$work" commit -qm "ci worker: workflow" && git -C "$work" push -q
fi
git -C "$work" switch -q -c "$branch"
cp "$brief" "$work/BRIEF.md"
for f in "$@"; do cp -R "$f" "$work/"; done
git -C "$work" add -A && git -C "$work" commit -qm "ci worker: $(basename "$brief")"
sha=$(git -C "$work" rev-parse HEAD)
git -C "$work" push -q -u origin "$branch"; pushed=1
gh workflow run worker.yml -R "$repo" --ref "$branch"
id=""
for _ in $(seq 30); do  # the run appears a few seconds after the dispatch
  id=$(gh run list -R "$repo" -w worker.yml -b "$branch" --json databaseId,headSha -q ".[] | select(.headSha == \"$sha\") | .databaseId" | head -1)
  [ -n "$id" ] && break; sleep 2
done
[ -n "$id" ] || { echo "no run for $sha on $branch after 60 s"; exit 1; }
ok=1; gh run watch "$id" -R "$repo" --exit-status >/dev/null || { ok=0; echo "run $id did not succeed"; }
mkdir -p "$out"; gh run download "$id" -R "$repo" -n result -D "$out" || echo "no artifact (a failed secret scan uploads none)"
gh secret delete MCP_URL -R "$repo"; gh secret delete CLAUDE_CODE_OAUTH_TOKEN -R "$repo"
gh run delete "$id" -R "$repo" >/dev/null
echo "runner result in $out: $(ls "$out" | tr '\n' ' ')"
[ "$ok" = 1 ]
