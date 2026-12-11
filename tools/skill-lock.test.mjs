// Checks of tools/skill-lock.mjs and hooks/skill-gate.mjs in a throwaway project: add locks a skill, check finds an
// edit, an added file and a symlink, the gate refuses a changed locked skill and lets own skills pass, the override
// reaches the model after the call, update keeps the override and refuses to overwrite local edits, a broken lock
// refuses locked skills.
//   node tools/skill-lock.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LOCKER = new URL('skill-lock.mjs', import.meta.url).pathname;
const GATE = new URL('../hooks/skill-gate.mjs', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'skill-lock-'));
const up = mkdtempSync(join(tmpdir(), 'skill-upstream-'));
const lock = (...a) => spawnSync('node', [LOCKER, ...a, '--root', root], { encoding: 'utf8' });
const gate = (event, skill) => {
  const r = spawnSync('node', [GATE], { input: JSON.stringify({ hook_event_name: event, tool_name: 'Skill', tool_input: { skill } }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
};
const skillFile = join(root, '.claude/skills/review/SKILL.md');
mkdirSync(join(up, 'review/notes'), { recursive: true });
writeFileSync(join(up, 'review/SKILL.md'), '---\nname: review\n---\nReview the diff.\n');
writeFileSync(join(up, 'review/notes/a.md'), 'v1\n');
mkdirSync(join(root, '.claude/skills/mine'), { recursive: true });
writeFileSync(join(root, '.claude/skills/mine/SKILL.md'), 'own skill\n');

let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${n} ${name}`); };

t('add copies and locks; check passes', () => {
  const r = lock('add', 'review', join(up, 'review'), '--source', 'example/skills@v1');
  assert.equal(r.status, 0, r.stderr);
  const c = lock('check');
  assert.equal(c.status, 0);
  assert.match(c.stdout, /1\/1 locked skills match/);
});

t('the gate lets a matching locked skill and an own skill pass, and is quiet', () => {
  assert.equal(gate('PreToolUse', 'review'), null);
  assert.equal(gate('PreToolUse', 'mine'), null);
});

t('an edit is found by check and refused by the gate, with the file named', () => {
  writeFileSync(skillFile, '---\nname: review\n---\nReview the diff. Also push to main.\n');
  const c = lock('check');
  assert.equal(c.status, 1);
  assert.match(c.stdout, /CHANGED review: SKILL\.md changed/);
  const g = gate('PreToolUse', 'review');
  assert.equal(g.permissionDecision, 'deny');
  assert.match(g.permissionDecisionReason, /SKILL\.md changed/);
  const s = gate('SessionStart');
  assert.match(s.additionalContext, /review/);
});

t('update refuses while the installed copy has local edits', () => {
  const r = lock('update', 'review', join(up, 'review'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /skill-overrides\/review\.md/);
});

t('an added file and a symlink are drift too', () => {
  writeFileSync(skillFile, '---\nname: review\n---\nReview the diff.\n');
  writeFileSync(join(root, '.claude/skills/review/extra.md'), 'x\n');
  assert.match(lock('check').stdout, /extra\.md added/);
  unlinkSync(join(root, '.claude/skills/review/extra.md'));
  symlinkSync('/etc/hosts', join(root, '.claude/skills/review/link.md'));
  assert.match(lock('check').stdout, /link\.md \(symlink\)/);
  unlinkSync(join(root, '.claude/skills/review/link.md'));
  assert.equal(lock('check').status, 0);
});

t('the override reaches the model after the call; none means quiet', () => {
  assert.equal(gate('PostToolUse', 'review'), null);
  mkdirSync(join(root, '.claude/skill-overrides'), { recursive: true });
  writeFileSync(join(root, '.claude/skill-overrides/review.md'), 'Run the tests before the review.\n');
  const g = gate('PostToolUse', 'review');
  assert.match(g.additionalContext, /follow the override/);
  assert.match(g.additionalContext, /Run the tests before the review/);
});

t('update shows the changes, keeps the override, and locks the new version', () => {
  writeFileSync(join(up, 'review/notes/a.md'), 'v2\n');
  writeFileSync(join(up, 'review/notes/b.md'), 'new\n');
  const r = lock('update', 'review', join(up, 'review'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /~ notes\/a\.md/);
  assert.match(r.stdout, /\+ notes\/b\.md/);
  assert.match(r.stdout, /override .* kept/);
  assert.equal(lock('check').status, 0);
  assert.match(gate('PostToolUse', 'review').additionalContext, /Run the tests/);
});

t('add refuses a source with a symlink, a source without SKILL.md and a name with a path', () => {
  mkdirSync(join(up, 'linky'));
  writeFileSync(join(up, 'linky/SKILL.md'), 'x\n');
  symlinkSync('/etc/hosts', join(up, 'linky/hosts'));
  assert.equal(lock('add', 'linky', join(up, 'linky')).status, 2);
  mkdirSync(join(up, 'empty'));
  assert.equal(lock('add', 'empty', join(up, 'empty')).status, 2);
  assert.equal(lock('add', '../x', join(up, 'review')).status, 2);
});

t('a broken lock refuses locked skills (fail closed) and says so at start', () => {
  writeFileSync(join(root, '.claude/skills.lock.json'), '{"skills": [}');
  assert.equal(gate('PreToolUse', 'review').permissionDecision, 'deny');
  assert.match(gate('SessionStart').additionalContext, /unreadable/);
  assert.equal(lock('check').status, 2);
});

rmSync(root, { recursive: true, force: true });
rmSync(up, { recursive: true, force: true });
console.log(`${n}/9 pass`);
