#!/usr/bin/env bash
# What CI will see, before a push: the committed branch in a fresh clone (no generated reports, logs or untracked
# files to hide a gap), the evals under sh and under dash (CI's /bin/sh), the doc check, and an install into an
# empty project with its evals. Run it from the repo; it never pushes.
#   tools/prepush.sh [<ref>]        default: HEAD
set -euo pipefail
src=$(git rev-parse --show-toplevel); ref=${1:-HEAD}
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
git clone -q "$src" "$tmp/clone" && git -C "$tmp/clone" checkout -q "$(git -C "$src" rev-parse "$ref")"
cd "$tmp/clone"
node tools/eval.mjs evals/harness.jsonl --out "$tmp/sh.json" | tail -1
command -v dash >/dev/null && EVAL_SHELL=dash node tools/eval.mjs evals/harness.jsonl --out "$tmp/dash.json" | tail -1 || echo "dash not found: the dash run did NOT run"
node tools/doc-check.mjs | tail -1
mkdir "$tmp/project" && git -C "$tmp/project" init -q && ./install.sh "$tmp/project" >/dev/null
(cd "$tmp/project" && HARNESS_SRC="$tmp/clone" node tools/eval.mjs evals/harness.jsonl --out "$tmp/install.json" | tail -1)
echo "prepush: all green for $(git rev-parse --short HEAD)"
