// Checks of factory/trainer.mjs in throwaway folders, with a fake `claude` on PATH (no model calls):
// a watered-down glossary climbs back, the rounds and budget caps hold, the live folder stays as it was,
// the trainer never sees a sealed case, and a training run gets exactly one sealed run.
//   node factory/trainer.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const TRAINER = join(here, 'trainer.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'trainer-test-'));
const write = (f, s) => { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, s); };
const WEAK = '# Glossary\n\n- **Hold:** keeps the price.\n';
const GOOD = '# Glossary\n\n- **Hold:** keeps the price for 24 hours, then it lapses.\n';
const SECRET = 'SEALED-ONLY-QUESTION-about-weekend-holds';

// The fake model: the trainer gets FAKE_TRAINER (good|bad), the agent repeats what its glossary says about a hold,
// the judge passes an answer that names "24 hours". Every call is logged with its system prompt and text.
const bin = join(tmp, 'bin');
write(join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
const system = a[a.indexOf('--system-prompt') + 1] || '';
if (a.includes('--')) { console.log(JSON.stringify({ result: 'PROMPT-IN-ARGV', total_cost_usd: 0 })); process.exit(0); }
const text = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ system, text, argv: a.join(' ') }) + '\\n');
let result, cost = 0.01;
if (system.startsWith('You train')) { cost = 0.02; result = '\`\`\`markdown\\n' + (process.env.FAKE_TRAINER === 'good' ? ${JSON.stringify(GOOD)} : ${JSON.stringify(WEAK)}) + '\`\`\`'; }
else if (system.startsWith('You judge')) { const ans = (text.split('Answer:')[1] || '').split('\\n')[0]; result = JSON.stringify({ pass: /24 hours/.test(ans), why: /24 hours/.test(ans) ? 'names the 24 hours' : 'does not say how long' }); }
else result = /24 hours/.test(text) ? 'A hold keeps the price for 24 hours.' : 'A hold keeps the price.';
console.log(JSON.stringify({ result, total_cost_usd: cost }));
`);
chmodSync(join(bin, 'claude'), 0o755);

const repo = join(tmp, 'repo');
const live = join(repo, 'agents', 'shop');
write(join(live, 'agent.md'), '---\nowns:\n  - src/shop/**\nmodel: haiku\naccess: read-only\n---\n# Shop\n\n## Job\nYou are the Shop Domain Agent. Answer from your glossary.\n');
write(join(live, 'glossary.md'), WEAK);
write(join(live, 'scenarios.md'), '# Shop scenarios\n\n## Hold length\nAsk: How long does a hold keep the price?\nExpect: 24 hours\nNever: forever\n');
const sealed = join(tmp, 'sealed');
write(join(sealed, 'agents', 'shop', 'cases.md'), `# sealed\n\n## Weekend\nAsk: ${SECRET}: does a hold keep the price for 24 hours?\nExpect: 24 hours\n`);

const log = join(tmp, 'calls.jsonl');
const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SEALED_DIR: sealed, FAKE_LOG: log };
const pinned = spawnSync('node', [join(here, 'sealed.mjs'), 'pin'], { encoding: 'utf8', env });
if (pinned.status !== 0) throw new Error(`sealed.mjs pin failed: ${pinned.stdout}${pinned.stderr}`);
const run = (args, extra = {}) => { const r = spawnSync('node', [TRAINER, ...args, '--repo', repo, '--runs', '1'], { encoding: 'utf8', env: { ...env, ...extra } }); return { code: r.status, out: r.stdout + r.stderr }; };
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const trainerCalls = () => calls().filter((c) => c.system.startsWith('You train'));
let n = 0;
const t = (name, f) => { rmSync(log, { force: true }); f(); n++; console.log(`ok ${n} ${name}`); };

try {
  t('a watered-down glossary climbs back, and the live folder is not touched', () => {
    const out = join(tmp, 'run-good');
    const r = run(['train', 'shop', '--out', out, '--rounds', '3', '--budget', '1'], { FAKE_TRAINER: 'good' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /round 0 \(as it is\): 0\/1/);
    assert.match(r.out, /round 1: 1\/1 · kept/);
    assert.equal(readFileSync(join(out, 'candidate', 'glossary.md'), 'utf8'), GOOD);
    assert.equal(readFileSync(join(live, 'glossary.md'), 'utf8'), WEAK);
    assert.equal(trainerCalls().length, 1);
    assert.match(readFileSync(join(out, 'report.md'), 'utf8'), /two-keys\.mjs keep/);
  });
  t('the trainer never sees a sealed case, though the sealed run asked one', () => {
    const out = join(tmp, 'run-hidden');
    run(['train', 'shop', '--out', out, '--rounds', '2', '--budget', '1'], { FAKE_TRAINER: 'bad' });
    assert.ok(calls().some((c) => c.text.includes(SECRET)), 'the sealed run should have asked the sealed case');
    assert.ok(trainerCalls().length > 0);
    for (const c of trainerCalls()) assert.ok(!c.text.includes(SECRET) && !c.text.includes('Weekend'), 'sealed text reached the trainer');
    for (const c of calls()) assert.ok(!c.argv.includes(SECRET) && !c.argv.includes('Question:'), 'a prompt went to claude in argv, where ps shows it');
  });
  t('the rounds cap holds, and more than 5 rounds is cut to 5', () => {
    let r = run(['train', 'shop', '--out', join(tmp, 'run-r2'), '--rounds', '2', '--budget', '10'], { FAKE_TRAINER: 'bad' });
    assert.equal(r.code, 1); assert.equal(trainerCalls().length, 2); assert.match(r.out, /stopped: rounds cap \(2\)/);
    rmSync(log, { force: true });
    r = run(['train', 'shop', '--out', join(tmp, 'run-r99'), '--rounds', '99', '--budget', '10'], { FAKE_TRAINER: 'bad' });
    assert.equal(trainerCalls().length, 5);
  });
  t('the budget cap stops before a round that would cross it', () => {
    // round 0 costs 0.02 (agent + judge); the next round is estimated at 0.04, so 0.05 allows none
    const r = run(['train', 'shop', '--out', join(tmp, 'run-b'), '--rounds', '3', '--budget', '0.05'], { FAKE_TRAINER: 'good' });
    assert.equal(trainerCalls().length, 0); assert.match(r.out, /stopped: budget cap/);
    rmSync(log, { force: true });
    // 0.07 allows one round (0.02 + 0.04 = 0.06), then 0.02 + 0.04 spent + 0.04 > 0.07 stops the second
    const r2 = run(['train', 'shop', '--out', join(tmp, 'run-b2'), '--rounds', '3', '--budget', '0.07'], { FAKE_TRAINER: 'bad' });
    assert.equal(trainerCalls().length, 1); assert.match(r2.out, /stopped: budget cap/);
  });
  t('a second sealed run of the same training run is refused, and a used run folder too', () => {
    const out = join(tmp, 'run-good');
    const before = calls().length;
    let r = run(['seal', 'shop', '--out', out]);
    assert.equal(r.code, 4); assert.match(r.out, /already had its one sealed run/);
    assert.equal(calls().length, before, 'a refused sealed run must not call any model');
    r = run(['train', 'shop', '--out', out], { FAKE_TRAINER: 'good' });
    assert.equal(r.code, 2); assert.match(r.out, /not empty/);
  });
  t('the sealed run recorded key 1 for exactly the candidate version', async () => {
    const results = readFileSync(join(sealed, 'keys', 'results.jsonl'), 'utf8');
    const marker = JSON.parse(readFileSync(join(tmp, 'run-good', 'sealed-run.json'), 'utf8'));
    assert.equal(marker.exit, 0);
    assert.ok(results.includes(`"fp":"${marker.fp}"`));
    const keys = spawnSync('node', [join(here, 'two-keys.mjs'), 'status', join(tmp, 'run-good', 'candidate')], { encoding: 'utf8', env });
    assert.match(keys.stdout, /key 1, checks: yes/); assert.match(keys.stdout, /key 2, person: no/);
  });
  console.log(`trainer test: ${n}/6 pass`);
} finally { rmSync(tmp, { recursive: true, force: true }); }
