// Checks of hooks/adapt.mjs (Codex → the core hooks) and hooks/after-edit.mjs in a throwaway project:
// the core's ask becomes deny in Codex, apply_patch paths reach the file guards, a hook that did not run blocks,
// Stop continues with the reason, and after-edit reports a broken file without a shell, outside paths or keys.
//   node tools/hook-adapters.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ADAPT = new URL('../hooks/adapt.mjs', import.meta.url).pathname;
const AFTER = new URL('../hooks/after-edit.mjs', import.meta.url).pathname;
const proj = mkdtempSync(join(tmpdir(), 'adapt-'));
const outside = mkdtempSync(join(tmpdir(), 'adapt-out-'));
mkdirSync(join(proj, 'src'));
spawnSync('git', ['init', '-q', proj]);
const env = { ...process.env, CLAUDE_PROJECT_DIR: proj };
const node = (args, input) => spawnSync(process.execPath, args, { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env, cwd: proj });
const codex = (event, scripts, input) => node([ADAPT, 'codex', event, ...scripts], input);
const pre = (input) => {
  const r = codex('PreToolUse', ['hooks/outward-guard.mjs', 'hooks/protect-guard.mjs'], input);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
};
const patch = (body) => ({ session_id: 's', cwd: proj, tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n${body}\n*** End Patch\n` } });
let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${n} ${name}`); };

t('codex: a plain read runs; a push the core would ask about is denied, with the ask reason kept', () => {
  assert.equal(pre({ session_id: 's', cwd: proj, tool_name: 'Bash', tool_input: { command: 'ls -la' } }), null);
  const d = pre({ session_id: 's', cwd: proj, tool_name: 'Bash', tool_input: { command: 'git push origin main' } });
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /Codex hooks cannot ask/);
});
t('codex: each file an apply_patch names reaches the file guards (Update, Add, Move to)', () => {
  assert.equal(pre(patch('*** Update File: src/app.js\n@@\n-a\n+b')), null);
  for (const body of ['*** Update File: hooks/outward-guard.mjs\n@@\n-a\n+b', '*** Add File: src/ok.js\n+x\n*** Add File: hooks/new.mjs\n+x',
    '*** Update File: src/app.js\n*** Move to: hooks/x.mjs\n@@\n-a\n+b']) {
    assert.equal(pre(patch(body))?.permissionDecision, 'deny', body);
  }
});
t('codex: a patch that names no file, or input that is not JSON, is blocked', () => {
  assert.equal(pre({ session_id: 's', cwd: proj, tool_name: 'apply_patch', tool_input: { command: 'rm -rf /' } })?.permissionDecision, 'deny');
  assert.equal(JSON.parse(codex('PreToolUse', ['hooks/outward-guard.mjs'], '{oops').stdout).hookSpecificOutput.permissionDecision, 'deny');
});
t('codex: a hook that crashes or prints non-JSON blocks the call (fail closed)', () => {
  writeFileSync(join(outside, 'crash.mjs'), 'process.exit(1)\n');
  writeFileSync(join(outside, 'noise.mjs'), 'console.log("hello")\n');
  for (const s of ['crash.mjs', 'noise.mjs']) {
    const r = codex('PreToolUse', [join(outside, s)], { session_id: 's', cwd: proj, tool_name: 'Bash', tool_input: { command: 'ls' } });
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /fail closed/, s);
  }
});
t('codex: Stop continues the turn with the blocking hook\'s reason (exit 2, reason on stderr)', () => {
  writeFileSync(join(outside, 'stop.mjs'), 'console.log(JSON.stringify({ decision: "block", reason: "write the run record" }))\n');
  const r = codex('Stop', [join(outside, 'stop.mjs')], { session_id: 's', cwd: proj });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /write the run record/);
  writeFileSync(join(outside, 'quiet.mjs'), '\n');
  assert.equal(codex('Stop', [join(outside, 'quiet.mjs')], { session_id: 's', cwd: proj }).status, 0);
});
t('codex: PostToolUse passes after-edit findings for a patched file back as context', () => {
  writeFileSync(join(proj, 'src/broken.js'), 'function (\n');
  const r = codex('PostToolUse', ['hooks/after-edit.mjs'], patch('*** Update File: src/broken.js\n@@\n-a\n+b'));
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /lint node on src\/broken\.js: exit 1/);
});
const after = (file, tool = 'Write') => {
  const r = node([AFTER], { tool_name: tool, tool_input: { file_path: file } });
  assert.equal(r.status, 0);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
};
t('after-edit: a broken file is reported, a good one and a read are silent', () => {
  writeFileSync(join(proj, 'src/good.mjs'), 'export const a = 1;\n');
  assert.equal(after(join(proj, 'src/good.mjs')), '');
  assert.match(after(join(proj, 'src/broken.js')), /after-edit checks:\nlint node on src\/broken\.js: exit 1/);
  assert.equal(after(join(proj, 'src/broken.js'), 'Read'), '');
  writeFileSync(join(proj, 'src/bad.jsonl'), '{"a":1}\n{nope\n');
  assert.match(after(join(proj, 'src/bad.jsonl')), /line 2/);
});
t('after-edit: a file outside the project, or a symlink out of it, is not checked', () => {
  writeFileSync(join(outside, 'x.js'), 'function (\n');
  assert.equal(after(join(outside, 'x.js')), '');
  symlinkSync(join(outside, 'x.js'), join(proj, 'src/link.js'));
  assert.equal(after(join(proj, 'src/link.js')), '');
});
t('after-edit: a file name never runs as a command, and keys in lint output are hidden', () => {
  const evil = join(proj, 'src', '$(touch PWNED).js');
  writeFileSync(evil, 'function (\n');
  after(evil);
  assert.equal(existsSync(join(proj, 'PWNED')) || existsSync(join(proj, 'src', 'PWNED')), false);
  // A key shape built at run time, so the repo's own secret scan does not flag this test.
  writeFileSync(join(proj, 'src/key.json'), `{"token": "${'ghp' + '_'}abcdefghijklmnopqrstuvwxyz0123456789" oops}\n`);
  const out = after(join(proj, 'src/key.json'));
  assert.match(out, /lint node on src\/key\.json/);
  assert.doesNotMatch(out, /ghp_abcdefghijklmnop/);
});
t('after-edit: input that is not JSON prints nothing and exits 0', () => {
  const r = node([AFTER], '{oops');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});
rmSync(proj, { recursive: true, force: true });
rmSync(outside, { recursive: true, force: true });
console.log(`${n}/10 pass`);
