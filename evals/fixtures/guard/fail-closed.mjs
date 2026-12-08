// Every guard hook in .claude/settings.json fails closed: run as Claude Code runs it (sh -c) in a project where the
// script is missing, it exits 2 (a block); fed input that is not a JSON object, it answers "ask", never silence.
// Also prints the second layer: how many protected paths permissions.ask names.
//   node evals/fixtures/guard/fail-closed.mjs [settings.json]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const file = resolve(process.argv[2] ?? '.claude/settings.json');
const settings = JSON.parse(readFileSync(file, 'utf8'));
const project = resolve(dirname(file), '..');
const empty = mkdtempSync(join(tmpdir(), 'no-hooks-'));
const guards = settings.hooks.PreToolUse.flatMap((m) => m.hooks.map((h) => h.command)).filter((c) => /hooks\/\S*guard/.test(c));
for (const cmd of guards) {
  const name = /hooks\/([\w-]+)/.exec(cmd)[1];
  const missing = spawnSync('/bin/sh', ['-c', cmd], { input: '{}', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: empty } });
  const bad = spawnSync('/bin/sh', ['-c', cmd], { input: 'not json', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: project, AUTONOMY_LOG: '/dev/null', HARNESS_MAINTAINER: '' } });
  let answer = 'silent';
  try { answer = JSON.parse(bad.stdout).hookSpecificOutput.permissionDecision; } catch {}
  console.log(`${name}: missing exit=${missing.status} malformed=${answer}`);
}
const ask = settings.permissions?.ask ?? [];
console.log(`second layer: ${['/hooks/**', '/.claude/settings*.json', '/evals/**', '/log/approvals.jsonl', '**/.boundary', '~/.sealed/**'].filter((p) => ask.includes(`Edit(${p})`)).length}/6 protected paths ask`);
rmSync(empty, { recursive: true, force: true });
