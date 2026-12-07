#!/bin/sh
# Builds a throwaway home and project for tools/context-audit.mjs: memory with an import, skills, a big and a small
# stdio MCP server and a remote one; prints the audit with all servers, then without the big one.
set -e
here=$(cd "$(dirname "$0")" && pwd); d=$(mktemp -d)
mkdir -p "$d/home/.claude/skills/one" "$d/proj"
printf 'Global rules.\n@extra.md\n' > "$d/home/.claude/CLAUDE.md"; printf 'Imported rule text.\n' > "$d/home/.claude/extra.md"
printf -- '---\nname: one\ndescription: does one thing\n---\nbody that does not load at start\n' > "$d/home/.claude/skills/one/SKILL.md"
printf 'Project rules.\n' > "$d/proj/CLAUDE.md"
cat > "$d/proj/.mcp.json" <<JSON
{"mcpServers":{"big":{"command":"node","args":["$here/fake-mcp.mjs","30"]},"small":{"command":"node","args":["$here/fake-mcp.mjs","1"]},"far":{"type":"http","url":"https://example.invalid/mcp"}}}
JSON
node tools/context-audit.mjs --project "$d/proj" --home "$d/home"
node tools/context-audit.mjs --project "$d/proj" --home "$d/home" --without big | head -1
rm -rf "$d"
