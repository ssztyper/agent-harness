// Checks of tools/claim.mjs on a throwaway store: one agent wins a race for a ticket, a ticket from outside the team is
// never claimed, an expired claim is reset and the tries run out into needs-human, QA approval needs someone other than
// the agent, CI waits end, automerge fits only a named tier, and an unknown tier key is refused.
//   node tools/claim.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLAIM = new URL('claim.mjs', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'claim-'));
const store = join(dir, 'claims.json');
const config = join(dir, 'runner.json');
writeFileSync(config, JSON.stringify({
  maxAttempts: 2, attemptWindowHours: 24, claimTtlMinutes: 60, ci: { maxWaitMinutes: 30 }, team: ['ana', 'bo'],
  automerge: { tiers: [{ name: 'small-team', qa: 'approved', ci: 'green', maxFiles: 10, authors: 'team' }] },
}));
const at = (min) => new Date(Date.UTC(2026, 0, 1, 12, 0) + min * 60000).toISOString();
const c = (min, ...a) => {
  const r = spawnSync('node', [CLAIM, '--store', store, '--config', config, ...a], { encoding: 'utf8', env: { ...process.env, CLAIM_NOW: at(min) } });
  return { code: r.status, out: JSON.parse(r.stdout) };
};

let n = 0;
const t = async (name, f) => { await f(); n++; console.log(`ok ${n} ${name}`); };

await t('two agents race for one ticket: exactly one holds it', async () => {
  const one = (agent) => new Promise((res) => {
    const p = spawn('node', [CLAIM, '--store', store, '--config', config, 'claim', 'T1', '--agent', agent, '--author', 'ana'], { env: { ...process.env, CLAIM_NOW: at(0) } });
    p.on('exit', res);
  });
  const codes = await Promise.all(['a1', 'a2', 'a3', 'a4'].map(one));
  assert.deepEqual(codes.sort(), [0, 4, 4, 4]);
  assert.equal(c(1, 'show', 'T1').out.state, 'in-progress');
});

await t('a ticket from outside the team goes to a person and is not claimed', () => {
  const r = c(0, 'claim', 'T2', '--agent', 'a1', '--author', 'stranger');
  assert.equal(r.code, 4);
  assert.equal(r.out.state, 'needs-human');
  assert.equal(r.out.label, 'agent:needs-human');
});

await t('an expired claim is reset; the last try leads to needs-human; a person reopens', () => {
  assert.equal(c(0, 'claim', 'T3', '--agent', 'a1', '--author', 'bo').code, 0);
  assert.equal(c(61, 'sweep').out.swept[0].state, 'claim-reset');
  assert.equal(c(62, 'claim', 'T3', '--agent', 'a2', '--author', 'bo').code, 0);
  assert.equal(c(130, 'show', 'T3').out.state, 'needs-human');
  assert.equal(c(131, 'claim', 'T3', '--agent', 'a3', '--author', 'bo').code, 4);
  assert.equal(c(132, 'reopen', 'T3').code, 2);
  assert.equal(c(133, 'reopen', 'T3', '--by', 'ana').out.state, 'ready');
});

await t('only the holder moves it; QA approval needs someone else; no skipping states', () => {
  c(0, 'claim', 'T4', '--agent', 'a1', '--author', 'ana');
  assert.equal(c(1, 'move', 'T4', 'qa', '--agent', 'a2').code, 4);
  assert.equal(c(1, 'move', 'T4', 'done', '--agent', 'a1').code, 4);
  assert.equal(c(2, 'move', 'T4', 'qa', '--agent', 'a1').out.state, 'qa');
  assert.equal(c(3, 'move', 'T4', 'merge-queue').code, 4);
  assert.equal(c(3, 'move', 'T4', 'merge-queue', '--by', 'a1').code, 4);
  assert.equal(c(4, 'move', 'T4', 'merge-queue', '--by', 'ana').out.state, 'merge-queue');
});

await t('merge-check: pending waits, a fitting tier merges alone, a big change asks', () => {
  assert.equal(c(5, 'merge-check', 'T4', '--files', '3', '--qa', 'approved', '--ci', 'pending').code, 5);
  const ok = c(6, 'merge-check', 'T4', '--files', '3', '--qa', 'approved', '--ci', 'green');
  assert.equal(ok.code, 0);
  assert.equal(ok.out.tier, 'small-team');
  assert.equal(c(6, 'merge-check', 'T4', '--files', '40', '--qa', 'approved', '--ci', 'green').code, 3);
  assert.equal(c(6, 'merge-check', 'T4', '--files', 'x', '--qa', 'approved', '--ci', 'green').code, 2);
});

await t('CI red resets; a CI wait past the limit resets on the next call', () => {
  assert.equal(c(7, 'merge-check', 'T4', '--files', '3', '--qa', 'approved', '--ci', 'red').code, 6);
  assert.equal(c(7, 'show', 'T4').out.state, 'claim-reset');
  c(10, 'claim', 'T5', '--agent', 'a1', '--author', 'ana');
  c(11, 'move', 'T5', 'qa', '--agent', 'a1');
  c(12, 'move', 'T5', 'merge-queue', '--by', 'bo');
  assert.equal(c(50, 'show', 'T5').out.state, 'claim-reset');
});

await t('release by a non-holder is refused; by the holder it resets', () => {
  c(0, 'claim', 'T6', '--agent', 'a1', '--author', 'ana');
  assert.equal(c(1, 'release', 'T6', '--agent', 'a2').code, 4);
  assert.equal(c(1, 'release', 'T6', '--agent', 'a1').out.state, 'claim-reset');
});

await t('a tier with an unknown criterion and a broken config are refused', () => {
  writeFileSync(config, JSON.stringify({ team: ['ana'], automerge: { tiers: [{ name: 'x', maxFile: 5 }] } }));
  const r = c(0, 'show');
  assert.equal(r.code, 2);
  assert.match(r.out.error, /unknown key "maxFile"/);
  writeFileSync(config, JSON.stringify({ maxAttempts: 0 }));
  assert.equal(c(0, 'show').code, 2);
});

rmSync(dir, { recursive: true, force: true });
console.log(`${n}/8 pass`);
