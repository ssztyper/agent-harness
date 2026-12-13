#!/bin/sh
# Makes a throwaway git repo for the verify-run evals and prints its path: one tracked file (a.txt), a .gitignore
# for *.tmp, and a task folder tasks/T-1 that is not ignored (so its log/ must be left out by the tool itself).
set -e
R=$(mktemp -d)
cd "$R"
git init -q
printf '*.tmp\n' > .gitignore
printf 'one\n' > a.txt
mkdir -p tasks/T-1
printf '# Task\n' > tasks/T-1/TASK.md
git add -A
git -c user.name=eval -c user.email=eval@example.invalid -c commit.gpgsign=false commit -qm init
printf '%s\n' "$R"
