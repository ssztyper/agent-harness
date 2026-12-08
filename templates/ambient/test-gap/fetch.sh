#!/usr/bin/env bash
# Input for the test-gap job, made by code: the commit's summary, the source files it changed with no test file changed
# beside them, and their diff. "Untested source files: none" ends the run before any model call (skipIf).
set -euo pipefail
sha=${EVENT_ID:?EVENT_ID is the commit}
# The id comes from an event anyone can emit: only a commit hash is taken, and only one git resolves to a commit, so it
# can never be read as a git option (--output=<file> writes a file).
[[ $sha =~ ^[0-9a-f]{7,40}$ ]] || { echo "EVENT_ID is not a commit hash (7-40 hex characters)" >&2; exit 2; }
sha=$(git rev-parse --verify --quiet --end-of-options "$sha^{commit}") || { echo "EVENT_ID $EVENT_ID is not a commit here" >&2; exit 2; }
test_re='(^|/)(tests?|__tests__|spec)/|[._-](test|spec)\.'
src_re='\.(m?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|c|cc|cpp|h|sh)$'
files=$(git diff-tree --no-commit-id --name-only -r --root "$sha")
tests=$(printf '%s\n' "$files" | grep -Ei "$test_re" || true)
untested=()
while IFS= read -r f; do
  [ -n "$f" ] || continue
  printf '%s\n' "$f" | grep -Eiq "$src_re" || continue
  printf '%s\n' "$f" | grep -Eiq "$test_re" && continue
  stem=$(basename "$f"); stem=${stem%%.*}
  printf '%s\n' "$tests" | grep -qi -- "$stem" && continue
  untested+=("$f")
done <<< "$files"
git show --stat --format='commit %h%n%s%n' "$sha"
echo
if [ ${#untested[@]} -eq 0 ]; then echo 'Untested source files: none'; exit 0; fi
echo "Untested source files: ${untested[*]}"
echo "Test files changed: ${tests:-none}"
echo
git show --format= "$sha" -- "${untested[@]}" | head -400
