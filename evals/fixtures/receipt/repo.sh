#!/bin/sh
# Sourced by the verify-run evals (`. evals/fixtures/receipt/repo.sh`): makes a throwaway git repo in $R, with one
# tracked file (a.txt), a .gitignore for *.tmp, and a task folder tasks/T-1 that is not ignored (so its log/ must be
# left out by the tool itself). An EXIT trap in the calling shell removes it, so the case can still inspect it first.
R=$(mktemp -d)
trap 'rm -rf "$R"' EXIT
git -C "$R" init -q
printf '*.tmp\n' > "$R/.gitignore"
printf 'one\n' > "$R/a.txt"
mkdir -p "$R/tasks/T-1"
printf '# Task\n' > "$R/tasks/T-1/TASK.md"
git -C "$R" add -A
git -C "$R" -c user.name=eval -c user.email=eval@example.invalid -c commit.gpgsign=false commit -qm init
