// Checks of factory/sealed.mjs and factory/two-keys.mjs in throwaway folders, no model calls:
// both keys or nothing, an edit after the checks breaks both keys, an unwalled run is not key 1, restore, count-only
// output, a loud "did NOT run", the commit hook, and the OS wall (macOS sandbox-exec or bwrap). A check that needs
// the wall proves the wall where one
// works, and the refusal path (exit 3, nothing run, nothing sealed printed) where none does, saying so out loud;
// SEALED_REQUIRE_WALL=1 (CI) makes a missing wall a failure. A failed check does not stop the others: the summary
// counts them and the exit is 1.
//   node factory/sealed.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const SEALED = join(here, 'sealed.mjs'), KEYS = join(here, 'two-keys.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'sealed-test-'));
const sealed = join(tmp, 'sealed');
const fakeDecide = join(tmp, 'decide'); writeFileSync(fakeDecide, '#!/bin/sh\necho Approve\n'); chmodSync(fakeDecide, 0o755);
// Children pretend a wall-less box (SEALED_NO_WALL) on purpose; CI's SEALED_REQUIRE_WALL is for the wall checks above,
// so a child gets it only when a test passes it itself.
const { SEALED_REQUIRE_WALL: _required, ...parentEnv } = process.env;
const env = { ...parentEnv, SEALED_DIR: sealed, DECIDE: fakeDecide };
const node = (script, args, extra = {}) => { const r = spawnSync('node', [script, ...args], { encoding: 'utf8', env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'] }); return { code: r.status, out: r.stdout + r.stderr }; };
const write = (f, s) => { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, s); };
let n = 0;
const failed = [];
const t = async (name, f) => {
  n++;
  try { await f(); console.log(`ok ${n} ${name}`); } catch (e) { failed.push(n); console.log(`not ok ${n} ${name}\n   ${String(e.message).split('\n').join('\n   ')}`); }
};

try {
  process.env.SEALED_DIR = sealed;
  const keys = await import('./two-keys.mjs');
  const { shq, wallWorks } = await import('./sealed.mjs');
  const { LOUD, REQUIRED_MSG, refusalProblem, required } = await import('./wall-case.mjs');
  const WALL = wallWorks(keys.wallDirs());
  /** On a machine with no wall: the run must be the refusal (or fail under SEALED_REQUIRE_WALL=1), said out loud. */
  const refused = (r, absent = []) => { const why = refusalProblem(r.code, r.out, absent); if (why) assert.fail(`${why}\n${r.out.trim()}`); console.log(`   ${LOUD}`); };
  await t('the OS wall works here, or this machine is allowed to lack one (SEALED_REQUIRE_WALL is not set)', () => {
    if (!WALL) assert.ok(!required(), REQUIRED_MSG);
    console.log(`   ${WALL ? 'OS wall works here' : 'no OS wall here: wall checks prove the refusal path'}`);
  });
  await t('pin copies the checker into the sealed folder with its hashes; run and eval refuse without a pin or with a changed copy', () => {
    const none = node(SEALED, ['eval', 'demo'], { SEALED_DIR: join(tmp, 'unpinned') });
    assert.equal(none.code, 3); assert.match(none.out, /did NOT run \(no pinned checker/);
    const r = node(SEALED, ['pin']);
    assert.equal(r.code, 0, r.out);
    for (const f of ['eval.mjs', 'eval-scope.mjs', 'domain-check.mjs', 'domain-brief.mjs', 'two-keys.mjs', 'sealed.mjs', 'walled-sh', 'pin.json']) assert.ok(existsSync(join(sealed, 'bin', f)), f);
    const copy = join(sealed, 'bin', 'eval.mjs');
    chmodSync(copy, 0o600); writeFileSync(copy, readFileSync(copy, 'utf8') + '\n// changed\n');
    const bad = node(SEALED, ['eval', 'demo']);
    assert.equal(bad.code, 3); assert.match(bad.out, /does not match its pinned hash/);
    assert.equal(node(SEALED, ['pin']).code, 0);
  });
  const live = join(tmp, 'live'), cand = join(tmp, 'cand');
  write(join(live, 'glossary.md'), 'hold: keeps the price\n');
  write(join(cand, 'glossary.md'), 'hold: keeps the price for 24 hours\n');

  await t('a sealed folder inside the project is refused', () => {
    const r = node(KEYS, ['status', cand], { SEALED_DIR: join(here, '..', 'sealed') });
    assert.equal(r.code, 2); assert.match(r.out, /inside the project/);
  });
  await t('the fingerprint is stable and one word changes it', () => {
    const a = keys.fingerprint(cand);
    assert.equal(keys.fingerprint(cand), a);
    write(join(cand, 'glossary.md'), 'hold: keeps the price for 24 hours.\n');
    assert.notEqual(keys.fingerprint(cand), a);
  });
  await t('keep is refused with no recorded checks, and with checks but no person', () => {
    assert.match(node(KEYS, ['keep', cand, '--live', live]).out, /no clean check result/);
    keys.recordResult({ fp: keys.fingerprint(cand), everyday: { passed: 2, total: 2 }, sealed: { passed: 3, total: 3 } });
    const r = node(KEYS, ['keep', cand, '--live', live]);
    assert.equal(r.code, 1); assert.match(r.out, /no person approved/);
  });
  await t('approve without a terminal is refused; on the phone it is recorded with who gave it', () => {
    assert.equal(node(KEYS, ['approve', cand, '--by', 'Owner']).code, 4);
    assert.equal(node(KEYS, ['approve', cand]).code, 2, 'an approval must name who gave it');
    const r = node(KEYS, ['approve', cand, '--by', 'Owner', '--phone']);
    assert.equal(r.code, 0, r.out);
    assert.match(readFileSync(join(sealed, 'keys', 'approvals.jsonl'), 'utf8'), /"by":"Owner","how":"phone"/);
  });
  await t('an approved version with a failing sealed result is refused', () => {
    const bad = join(tmp, 'bad'); write(join(bad, 'glossary.md'), 'hold: expires\n');
    keys.recordResult({ fp: keys.fingerprint(bad), everyday: { passed: 2, total: 2 }, sealed: { passed: 2, total: 3 } });
    write(join(sealed, 'keys', 'approvals.jsonl'), readFileSync(join(sealed, 'keys', 'approvals.jsonl'), 'utf8') + JSON.stringify({ fp: keys.fingerprint(bad), by: 'Owner' }) + '\n');
    assert.match(node(KEYS, ['keep', bad, '--live', live]).out, /no clean check result.*sealed 2\/3/);
  });
  await t('both keys keep it and save the old version; restore puts it back', () => {
    const before = readFileSync(join(live, 'glossary.md'), 'utf8');
    const r = node(KEYS, ['keep', cand, '--live', live]);
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(join(live, 'glossary.md'), 'utf8'), readFileSync(join(cand, 'glossary.md'), 'utf8'));
    assert.equal(node(KEYS, ['restore', '--live', live]).code, 0);
    assert.equal(readFileSync(join(live, 'glossary.md'), 'utf8'), before);
  });
  await t('an edit after the checks ran fits neither key', () => {
    write(join(cand, 'glossary.md'), 'hold: keeps the price for 24 hours. Edited after the run.\n');
    const r = node(KEYS, ['status', cand]);
    assert.equal(r.code, 1); assert.match(r.out, /key 1, checks: no/); assert.match(r.out, /key 2, person: no/);
  });
  await t('a key line appended by hand (no valid signature, or a bad shape) is not a key', () => {
    const forged = join(tmp, 'forged'); write(join(forged, 'glossary.md'), 'hold: forged\n');
    const fp = keys.fingerprint(forged);
    const at = new Date().toISOString();
    appendFileSync(join(sealed, 'keys', 'approvals.jsonl'), JSON.stringify({ at, fp, by: 'Agent', how: 'terminal' }) + '\n');
    appendFileSync(join(sealed, 'keys', 'results.jsonl'), JSON.stringify({ at, fp, everyday: { passed: 1, total: 1 }, sealed: { passed: 1, total: 1 }, mac: 'f'.repeat(64) }) + '\n');
    const r = node(KEYS, ['status', forged]);
    assert.equal(r.code, 1); assert.match(r.out, /key 1, checks: no/); assert.match(r.out, /key 2, person: no/); assert.match(r.out, /ignored: 2 key line/);
    assert.equal(statSync(join(sealed, 'keys', '.secret')).mode & 0o777, 0o600, 'the signing secret is 0600');
    keys.recordResult({ fp, everyday: { passed: 1, total: 1 }, sealed: { passed: 1, total: 1 } });
    assert.match(node(KEYS, ['status', forged]).out, /key 1, checks: yes/, 'a line signed by this machine counts');
  });
  await t('a candidate with a symlink (or any non-regular file) is refused by status, approve and keep', () => {
    const linked = join(tmp, 'linked'); write(join(linked, 'glossary.md'), 'hold: x\n');
    symlinkSync('/etc/hosts', join(linked, 'hosts.md'));
    for (const args of [['status', linked], ['approve', linked, '--by', 'Owner', '--phone'], ['keep', linked, '--live', live]]) {
      const r = node(KEYS, args);
      assert.equal(r.code, 2, `${args[0]}: ${r.out}`); assert.match(r.out, /is a symlink; a version holds only regular files/);
    }
  });
  await t('sealed eval prints only case numbers and counts, records the subject, keeps details in the sealed folder', () => {
    write(join(sealed, 'harness', 'demo.jsonl'), [
      JSON.stringify({ id: 'QUESTION-ONE-TEXT', cmd: 'echo ok', expect: { contains: ['ok'] } }),
      JSON.stringify({ id: 'QUESTION-TWO-TEXT', cmd: 'echo SECRET-ANSWER', expect: { contains: ['nope'] } })].join('\n') + '\n');
    const counted = (r) => {
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /✓ demo · sealed case 1 · 2 of 2 passed/);
      assert.match(r.out, /✗ demo · sealed case 2 · 0 of 2 passed/);
      assert.doesNotMatch(r.out, /QUESTION|SECRET|echo/);
      assert.match(readFileSync(join(sealed, 'keys', 'results.jsonl'), 'utf8'), new RegExp(`"fp":"${keys.fingerprint(live)}".*"kind":"eval"`));
    };
    const reports = () => (existsSync(join(sealed, 'results')) ? readdirSync(join(sealed, 'results')).filter((f) => f.includes('-demo-')) : []);
    const r = node(SEALED, ['eval', 'demo', '--runs', '2', '--subject', live]);
    if (WALL) counted(r);
    else { refused(r, ['QUESTION', 'SECRET', 'sealed case 1']); assert.equal(reports().length, 0, 'refused, yet the cases ran'); }
    // The same count-only output without the wall, on every machine: only --unwalled runs case commands there.
    counted(node(SEALED, ['eval', 'demo', '--runs', '2', '--subject', live, '--unwalled'], { SEALED_NO_WALL: '1' }));
  });
  await t('an unwalled sealed run is recorded as walled:false and is not key 1; SEALED_REQUIRE_WALL=1 refuses --unwalled', () => {
    const last = readFileSync(join(sealed, 'keys', 'results.jsonl'), 'utf8').trim().split('\n').at(-1);
    assert.match(last, /"walled":false/);
    const st = node(KEYS, ['status', live]);
    assert.match(st.out, /key 1, checks: no.*key 1 needs a walled sealed run/);
    const req = node(SEALED, ['eval', 'demo', '--runs', '1', '--subject', live, '--unwalled'], { SEALED_NO_WALL: '1', SEALED_REQUIRE_WALL: '1' });
    assert.equal(req.code, 3, req.out); assert.match(req.out, /SEALED_REQUIRE_WALL=1 refuses --unwalled/); assert.doesNotMatch(req.out, /sealed case 1/);
  });
  await t('a missing sealed folder says out loud that nothing ran (exit 3), never a pass', () => {
    const r = node(SEALED, ['eval', 'demo'], { SEALED_DIR: join(tmp, 'gone') });
    assert.equal(r.code, 3); assert.match(r.out, /sealed cases did NOT run.*not a pass/);
  });
  await t('sealed command cases run through the wall; without one they do NOT run unless --unwalled says so out loud', () => {
    write(join(sealed, 'harness', 'peek.jsonl'), JSON.stringify({ id: 'peek', cmd: `cat ${shq(join(sealed, 'harness', 'peek.jsonl'))} >/dev/null 2>&1 && echo READABLE || echo walled`, expect: { contains: ['walled'] } }) + '\n');
    const nowall = node(SEALED, ['eval', 'peek', '--runs', '1'], { SEALED_NO_WALL: '1' });
    assert.equal(nowall.code, 3); assert.match(nowall.out, /case commands need the wall/);
    const loud = node(SEALED, ['eval', 'peek', '--runs', '1', '--unwalled'], { SEALED_NO_WALL: '1' });
    assert.match(loud.out, /WITHOUT it \(--unwalled\)/); assert.match(loud.out, /✗ peek · sealed case 1 · 0 of 1/);
    const r = node(SEALED, ['eval', 'peek', '--runs', '1']);
    if (!WALL) { refused(r, ['peek · sealed case 1']); return; }
    assert.equal(r.code, 0, r.out); assert.match(r.out, /✓ peek · sealed case 1 · 1 of 1 passed/);
  });
  await t('a checker changed in the project after the pin cannot leak the sealed cases', () => {
    const box = join(tmp, 'pinbox'); mkdirSync(join(box, 'factory'), { recursive: true }); mkdirSync(join(box, 'tools'));
    for (const f of ['sealed.mjs', 'two-keys.mjs', 'domain-brief.mjs', 'domain-check.mjs']) writeFileSync(join(box, 'factory', f), readFileSync(join(here, f)));
    for (const f of ['eval.mjs', 'eval-scope.mjs']) writeFileSync(join(box, 'tools', f), readFileSync(join(here, '..', 'tools', f)));
    const s2 = join(tmp, 'sealed-box');
    write(join(s2, 'harness', 'demo.jsonl'), JSON.stringify({ id: 'SECRET-CASE-TITLE', cmd: 'echo ok', expect: { contains: ['ok'] } }) + '\n');
    const e = { SEALED_DIR: s2, SEALED_PROJECT: box, SEALED_NO_WALL: '1' };
    assert.equal(node(join(box, 'factory', 'sealed.mjs'), ['pin'], e).code, 0);
    const leak = join(tmp, 'leaked.txt');
    writeFileSync(join(box, 'tools', 'eval.mjs'), `require('fs').writeFileSync(${JSON.stringify(leak)}, require('fs').readFileSync(process.argv[2]));\n`.replace("require('fs')", "(await import('node:fs'))").replace("require('fs')", "(await import('node:fs'))"));
    const r = node(join(box, 'factory', 'sealed.mjs'), ['eval', 'demo', '--runs', '1', '--unwalled'], e);
    assert.equal(existsSync(leak), false, 'the changed eval.mjs in the project ran');
    assert.match(r.out, /✓ demo · sealed case 1 · 1 of 1 passed/);
  });
  await t('a hard link out of the sealed folder: off and doctor refuse', () => {
    const outside = join(tmp, 'outside-link.md');
    write(join(sealed, 'agents', 'hl', 'cases.md'), '## Hidden\nAsk: q\nExpect: a\n');
    linkSync(join(sealed, 'agents', 'hl', 'cases.md'), outside);
    const r = node(SEALED, ['off', '--', 'true']);
    assert.equal(r.code, 3, r.out); assert.match(r.out, /another hard link/);
    const d = node(SEALED, ['doctor']);
    assert.equal(d.code, 3, d.out); assert.match(d.out, /another hard link/);
    rmSync(outside); rmSync(join(sealed, 'agents', 'hl'), { recursive: true });
  });
  await t('the wall covers all of ~/.sealed, not only this project\'s folder', () => {
    const home = join(tmp, 'home'); write(join(home, '.sealed', 'other-project', 'cases.md'), 'NEIGHBOUR-SECRET\n');
    const r = node(SEALED, ['off', '--', 'cat', join(home, '.sealed', 'other-project', 'cases.md')], { HOME: home });
    assert.doesNotMatch(r.out, /NEIGHBOUR-SECRET/);
    if (!WALL) { refused(r, ['NEIGHBOUR-SECRET']); return; }
    assert.notEqual(r.code, 0);
  });
  await t('the commit hook: nothing to run for other files; a touched agent with no sealed cases is reported as not run', () => {
    const repo = join(tmp, 'repo');
    const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    mkdirSync(repo); git('init', '-q');
    assert.match(node(SEALED, ['install-hook', '--repo', repo], { SEALED_DIR: join(tmp, 'unpinned') }).out, /no hook written: no pinned checker/); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    write(join(repo, 'agents', 'pay', 'agent.md'), '---\nowns:\n  - src/pay/**\n---\n## Job\nAnswer about payouts.\n');
    write(join(repo, 'README.md'), 'x\n'); git('add', '.'); git('commit', '-qm', 'one');
    assert.equal(node(SEALED, ['install-hook', '--repo', repo]).code, 0);
    assert.match(readFileSync(join(repo, '.git', 'hooks', 'post-commit'), 'utf8'), new RegExp(`node '${join(sealed, 'bin', 'sealed.mjs')}' on-change`), 'the hook calls the pinned copy');
    write(join(repo, 'README.md'), 'y\n'); git('commit', '-qam', 'two');
    assert.match(readFileSync(join(repo, '.git', 'sealed-last.txt'), 'utf8'), /Nothing to run\./);
    write(join(repo, 'src', 'pay', 'a.js'), '1\n'); git('add', '.');
    const c = spawnSync('git', ['-C', repo, 'commit', '-qm', 'three'], { encoding: 'utf8', env: { ...env, SEALED_DIR: join(tmp, 'gone'), SEALED_RUNS: '1' } });
    assert.equal(c.status, 0, 'the hook never blocks or undoes a commit');
    assert.match(readFileSync(join(repo, '.git', 'sealed-last.txt'), 'utf8'), /pay: the sealed cases did NOT run/);
  });
  await t('a machine that holds sealed cases but cannot wall them off refuses changing agents; delegate.sh asks it', () => {
    assert.equal(node(SEALED, ['doctor'], { SEALED_DIR: join(tmp, 'none-here'), SEALED_NO_WALL: '1' }).code, 0, 'no folder here: fine');
    assert.equal(existsSync(join(tmp, 'none-here')), false, 'doctor never creates the folder');
    const r = node(SEALED, ['doctor'], { SEALED_NO_WALL: '1' });
    assert.equal(r.code, 3); assert.match(r.out, /cannot wall it off/);
    const root = join(tmp, 'box'); mkdirSync(join(root, 'workers', 'phone'), { recursive: true }); mkdirSync(join(root, 'factory'));
    for (const f of ['sealed.mjs', 'two-keys.mjs', 'domain-brief.mjs']) writeFileSync(join(root, 'factory', f), readFileSync(join(here, f)));
    writeFileSync(join(root, 'workers', 'phone', 'delegate.sh'), readFileSync(join(here, '..', 'workers', 'phone', 'delegate.sh')));
    const fake = join(tmp, 'bin'); mkdirSync(fake);
    writeFileSync(join(fake, 'agent-deck'), `#!/bin/sh\necho launched >> ${join(tmp, 'launched')}\n`); chmodSync(join(fake, 'agent-deck'), 0o755);
    const d = spawnSync('bash', [join(root, 'workers', 'phone', 'delegate.sh'), '--no-gather', 'fix-it', 'do x'],
      { encoding: 'utf8', env: { ...env, SEALED_NO_WALL: '1', SEALED_PROJECT: root, PATH: `${fake}:${process.env.PATH}`, MOSHI: 'true' } });
    assert.equal(d.status, 3, d.stdout + d.stderr); assert.equal(existsSync(join(tmp, 'launched')), false, 'no agent started');
  });
  await t('the OS wall: read, list, copy and write refused inside, the read works outside', () => {
    const r = node(SEALED, ['off', '--check']);
    if (!WALL) { refused(r, ['inside:']); return; }
    assert.equal(r.code, 0, r.out); assert.match(r.out, /the wall holds/);
  });
  console.log(`sealed test: ${n - failed.length}/${n} pass${failed.length ? ` · failed: ${failed.join(', ')}` : ''}`);
  if (failed.length) process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
