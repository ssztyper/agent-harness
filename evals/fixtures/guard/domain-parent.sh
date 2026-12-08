#!/bin/sh
# domain-brief.mjs as a hook: an agents/ folder above the project is never loaded (no model runs on it); one inside
# the project is. A fake `claude` on PATH answers, so no model is called.   sh evals/fixtures/guard/domain-parent.sh [hook]
hook=${1:-factory/domain-brief.mjs}
d=$(mktemp -d)
mkdir -p "$d/agents/up" "$d/p/agents/in" "$d/bin"
printf -- '---\nowns:\n  - "**"\n---\n## Job\nAdvise.\n' > "$d/agents/up/agent.md"
printf -- '---\nowns:\n  - "**"\n---\n## Job\nAdvise.\n' > "$d/p/agents/in/agent.md"
printf '#!/bin/sh\necho "{\\"result\\":\\"brief from a model\\"}"\n' > "$d/bin/claude"; chmod +x "$d/bin/claude"
call() { echo "{\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$1\"},\"session_id\":\"s$2\",\"cwd\":\"$d/p\"}" | PATH="$d/bin:$PATH" CLAUDE_PROJECT_DIR="$d/p" node "$hook"; }
printf 'outside project: '; call "$d/other.js" 1 | grep -o 'Agent [^ ]*' | tr '\n' ' '; echo
rm -r "$d/p/agents"
printf 'parent agents: '; call "$d/p/a.js" 2 | grep -o 'Agent [^ ]*' | tr '\n' ' '; echo
mkdir -p "$d/p/agents/in"; printf -- '---\nowns:\n  - "**"\n---\n## Job\nAdvise.\n' > "$d/p/agents/in/agent.md"
printf 'project agents: '; call "$d/p/a.js" 3 | grep -o 'Agent [^ ]*' | tr '\n' ' '; echo
rm -r "$d"
