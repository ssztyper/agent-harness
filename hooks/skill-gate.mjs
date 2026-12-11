#!/usr/bin/env node
// Skill gate (PreToolUse and PostToolUse on Skill, SessionStart): skills taken from outside are locked by
// tools/skill-lock.mjs, and this hook holds them to the lock.
//   PreToolUse:  a locked skill whose files differ from the lock is refused, with the files that changed, because a
//                skill is instructions the model follows and an upstream or local edit should not slip in unseen.
//                An unreadable lock refuses every locked-looking call (fail closed).
//   PostToolUse: when .claude/skill-overrides/<name>.md exists, its text goes to the model with the skill, marked as
//                the project's local change that wins where the two differ; so the upstream skill can be updated
//                without losing local fixes.
//   SessionStart: one line naming locked skills that changed, because a skill typed as /name may not pass the Skill
//                tool, and the model should hear it at least once.
// Skills not in the lock (your own) pass untouched. Off when the project has no lock and no overrides.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LOCK, OVERRIDES, drift, readLock, validName } from '../tools/skill-lock.mjs';

const MAX = 8000;

function decide(ev, root) {
  const event = ev.hook_event_name;
  const hasLock = existsSync(join(root, LOCK));
  if (event === 'SessionStart') {
    if (!hasLock) return null;
    let lock;
    try { lock = readLock(root); } catch (e) { return { ctx: `Skill lock unreadable (${e.message}): do not use skills from outside until a human fixes ${LOCK}.` }; }
    const bad = Object.keys(lock.skills).filter((n) => drift(root, n, lock.skills[n]).length);
    return bad.length ? { ctx: `Locked skills changed since their lock: ${bad.join(', ')}. Do not use them; a human runs: node tools/skill-lock.mjs check` } : null;
  }
  if (ev.tool_name !== 'Skill') return null;
  const name = String(ev.tool_input?.skill ?? '').replace(/^\//, '');
  if (!validName(name)) return null;
  if (event === 'PreToolUse') {
    if (!hasLock) return null;
    let lock;
    try { lock = readLock(root); } catch (e) { return { deny: `skill lock ${LOCK} is unreadable (${e.message}), so locked skills are refused until a human fixes it` }; }
    const entry = lock.skills[name];
    if (!entry) return null;
    const d = drift(root, name, entry);
    return d.length ? { deny: `skill "${name}" changed since its lock (${d.slice(0, 10).join(', ')}${d.length > 10 ? ', …' : ''}). A human reviews it: node tools/skill-lock.mjs check ${name}; local changes belong in ${OVERRIDES}/${name}.md` } : null;
  }
  if (event === 'PostToolUse') {
    const f = join(root, OVERRIDES, `${name}.md`);
    if (!existsSync(f)) return null;
    let text = readFileSync(f, 'utf8');
    if (text.length > MAX) text = `${text.slice(0, MAX)}\n[override cut at ${MAX} characters]`;
    return { ctx: `Local override for skill "${name}" (${OVERRIDES}/${name}.md, kept by this project). Where it differs from the skill, follow the override:\n${text}` };
  }
  return null;
}

let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  let ev;
  try { ev = JSON.parse(raw); } catch { ev = null; }
  if (!ev) {
    // A PreToolUse call we cannot read is refused; the other events stay quiet.
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'skill-gate could not read the hook input' } }));
    return;
  }
  const root = resolve(process.env.CLAUDE_PROJECT_DIR || ev.cwd || process.cwd());
  const r = decide(ev, root);
  if (!r) return;
  if (r.deny) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.deny } }));
  else process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: ev.hook_event_name, additionalContext: r.ctx } }));
});
