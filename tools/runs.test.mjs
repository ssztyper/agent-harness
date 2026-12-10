// Checks of tools/runs.mjs and hooks/runs-stop.mjs in a throwaway git repo: a record starts from the prompt with key
// shapes hidden, check finds a missing section or a "Used" line that names no single finding, used counts uses and
// lists stale findings, and the Stop hook asks once per session only when this session's own edits have no record.
//   node tools/runs.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RUNS = new URL('runs.mjs', import.meta.url).pathname;
const STOP = new URL('../hooks/runs-stop.mjs', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'runs-'));
const logs = mkdtempSync(join(tmpdir(), 'runs-transcripts-'));
const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' });
const runs = (args, input = '') => spawnSync('node', [RUNS, ...args, '--root', root], { input, encoding: 'utf8' });
// A transcript in the shape Claude Code writes: one assistant line per tool call.
const transcript = (session, edits) => {
  const f = join(logs, `${session.replace(/\W/g, '_')}.jsonl`);
  writeFileSync(f, edits.map((p) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(root, p) } }] } })).join('\n') + '\n');
  return f;
};
const stop = (session, edits = ['app.js']) => spawnSync('node', [STOP], { input: JSON.stringify({ session_id: session, transcript_path: transcript(session, edits) }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
git('init', '-q');
writeFileSync(join(root, 'KEEP.md'), [
  '# KEEP', '', '## Findings',
  '- the API refuses bodies over 1024 bytes · source: a.md:3 · how: ran',
  '- a CLI started through a symlink skips main · source: b.md:9 · how: ran',
  '- the API refuses empty names · source: c.md:1 · how: read', '',
].join('\n'));
writeFileSync(join(root, 'app.js'), 'x\n');
git('add', '-A');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');
let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${n} ${name}`); };

t('the Stop hook is silent without a runs/ folder, even with changed files', () => {
  writeFileSync(join(root, 'app.js'), 'changed\n');
  assert.equal(stop('s0').stdout, '');
});
t('new: the Goal is the prompt word for word, with a key shape hidden', () => {
  const r = runs(['new', 'fix-upload'], 'Fix the upload.\nUse token=abcdefghijklmnop123456 for the test.\n');
  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(join(root, r.stdout.trim()), 'utf8');
  assert.match(text, /^> Fix the upload\.$/m);
  assert.match(text, /\[secret hidden\]/);
  assert.doesNotMatch(text, /abcdefghijklmnop123456/);
  assert.equal(runs(['new', 'fix-upload'], 'again').status, 2, 'a second record of the same day and slug is refused');
});
const rec = () => join(root, 'runs', execFileSync('ls', [join(root, 'runs')], { encoding: 'utf8' }).trim().split('\n')[0]);
t('check: a fresh record passes; a missing section and a bad "Used" line fail', () => {
  assert.equal(runs(['check']).status, 0, runs(['check']).stdout);
  const good = readFileSync(rec(), 'utf8');
  writeFileSync(rec(), good.replace('## Open ends\n', '') + '- Used: "the API refuses" — ambiguous\n- Used: "nothing like this here" — none\n');
  const r = runs(['check']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /no "## Open ends" section/);
  assert.match(r.stdout, /matches 2 KEEP\.md lines/);
  assert.match(r.stdout, /matches no KEEP\.md line/);
  writeFileSync(rec(), good + '- Used: "skips main" — ran it through realpath\n');
  assert.equal(runs(['check']).status, 1, 'a quote under 12 characters is refused');
  writeFileSync(rec(), good + '- Used: "started through a symlink" — compared realpath\n');
  assert.equal(runs(['check']).status, 0);
});
t('used: counts each use against its finding; --stale lists the unused ones and changes nothing', () => {
  const before = readFileSync(join(root, 'KEEP.md'), 'utf8');
  const r = runs(['used']);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^1 use, last \d{4}-\d{2}-\d{2}: - a CLI started through a symlink/m);
  const s = runs(['used', '--stale', '30']);
  assert.match(s.stdout, /unused since ever: - the API refuses bodies/);
  assert.match(s.stdout, /2\/3 findings not used/);
  assert.equal(readFileSync(join(root, 'KEEP.md'), 'utf8'), before);
  assert.equal(runs(['used', '--stale', 'x']).status, 2);
});
t('Stop hook: no block while a record changed with the work', () => {
  assert.equal(stop('s1').stdout, '');
});
t('Stop hook: work without a record blocks once per session, then lets the agent stop', () => {
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'record');
  writeFileSync(join(root, 'app.js'), 'changed again\n');
  const first = stop('s2');
  assert.equal(JSON.parse(first.stdout).decision, 'block');
  assert.match(JSON.parse(first.stdout).reason, /app\.js/);
  assert.equal(stop('s2').stdout, '', 'the second stop in the same session passes');
  assert.ok(existsSync(join(root, 'log', 'runs-stop', 's2')));
  assert.equal(JSON.parse(stop('../../x').stdout).decision, 'block', 'another session asks again');
  assert.ok(!existsSync(join(root, '..', 'x')), 'a session id cannot write outside log/runs-stop');
});
t('Stop hook: a change this session did not make, or a session with no edits, is never asked about', () => {
  assert.equal(stop('s3', []).stdout, '', 'a read-only session (a headless review) is not asked for a record');
  assert.equal(stop('s4', ['other.js']).stdout, '', 'app.js changed earlier, not by this session');
  const none = spawnSync('node', [STOP], { input: JSON.stringify({ session_id: 's5' }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  assert.equal(none.stdout, '', 'no transcript: nothing to hold the session to');
});
t('Stop hook: broken input never fails the agent', () => {
  const r = spawnSync('node', [STOP], { input: '{not json', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});
rmSync(root, { recursive: true, force: true });
rmSync(logs, { recursive: true, force: true });
console.log(`${n}/8 pass`);
