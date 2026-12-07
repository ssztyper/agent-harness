// Checks of tools/flow-check.mjs, hooks/boundary-guard.mjs and the INCOMPLETE verdict of tools/eval.mjs, in a
// throwaway folder: each gate passes, fails and is incomplete where it should, the edit boundary refuses and allows.
//   node tools/flow-check.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const FLOW = join(here, 'flow-check.mjs'), GUARD = join(here, '..', 'hooks', 'boundary-guard.mjs'), EVAL = join(here, 'eval.mjs');
const root = mkdtempSync(join(tmpdir(), 'flow-'));
const task = join(root, 'tasks', 't1');
const env = { ...process.env, FLOW_ROOT: root, CLAUDE_PROJECT_DIR: root };
delete env.WORKER_BOUNDARY;
const flow = (...a) => { const r = spawnSync('node', [FLOW, task, ...a], { encoding: 'utf8', env, cwd: root }); return { code: r.status, out: r.stdout + r.stderr }; };
const guard = (file, extra = {}) => {
  const r = spawnSync('node', [GUARD], { input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: root }), encoding: 'utf8', env: { ...env, ...extra } });
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : 'allow';
};
const w = (f, s) => { mkdirSync(join(task, f, '..'), { recursive: true }); writeFileSync(join(task, f), s); };
let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${n} ${name}`); };

try {
  cpSync(join(here, '..', 'templates', 'task-flow'), task, { recursive: true });
  t('the untouched templates pass no gate', () => {
    assert.equal(flow('story').code, 1);
    assert.equal(flow('spec').code, 1);
    assert.equal(flow('plan').code, 1);
    assert.equal(flow('verify').code, 3);
  });
  t('story: who, what and why answered passes', () => {
    w('STORY.md', '- Who: a shop owner\n- What: sees refunds per day\n- Why: refunds are checked by hand today\n');
    assert.equal(flow('story').code, 0);
  });
  t('spec: a repeated AC id fails, unique ids pass', () => {
    w('SPEC.md', '- AC-01: an empty day shows 0\n- AC-01: a refund counts once\n');
    assert.match(flow('spec').out, /AC-01 appears twice/);
    w('SPEC.md', '- AC-01: an empty day shows 0\n- AC-02: a refund counts once\n');
    assert.equal(flow('spec').code, 0);
  });
  t('plan: an AC with no step, a step naming an unknown AC, a step with no Edits all fail', () => {
    w('PLAN.md', '## Step 1: totals\nACs: AC-01, AC-09\nEdits: src/report/**\n\n## Step 2: docs\nACs: AC-01\n');
    const r = flow('plan');
    assert.equal(r.code, 1);
    assert.match(r.out, /AC-02 has no step/); assert.match(r.out, /AC-09, which SPEC.md does not have/); assert.match(r.out, /Step 2 has no "Edits:"/);
    w('PLAN.md', '## Step 1: totals\nACs: AC-01, AC-02\nEdits: src/report/**, test/report.test.js\n');
    assert.equal(flow('plan').code, 0);
  });
  t('implement: a step starts only on a passing plan and writes the boundary', () => {
    assert.equal(flow('implement', '--step', '7').code, 1);
    assert.equal(flow('implement', '--step', '1').code, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(task, '.boundary'), 'utf8')).edits, ['src/report/**', 'test/report.test.js']);
  });
  t('boundary guard: edits inside the globs and in the task folder pass, outside are refused', () => {
    assert.equal(guard(join(root, 'src', 'report', 'day', 'sum.js')), 'allow');
    assert.equal(guard('test/report.test.js'), 'allow');
    assert.equal(guard(join(task, 'EVIDENCE.md')), 'allow');
    assert.equal(guard(join(root, 'src', 'billing', 'pay.js')), 'deny');
    assert.equal(guard(join(root, '..', 'elsewhere.js')), 'deny');
    assert.equal(guard(join(root, 'src', 'billing', 'pay.js'), { WORKER_BOUNDARY: 'src/billing/*.js' }), 'allow');
    assert.equal(flow('implement', '--done').code, 0);
    assert.equal(guard(join(root, 'src', 'billing', 'pay.js')), 'allow', 'no active step: no boundary');
  });
  t('verify: missing evidence is INCOMPLETE, a failing AC is FAIL, cited files and red/green make PASS', () => {
    w('EVIDENCE.md', '## AC-01\nResult: pass\nShown by: `log/run.txt`\n');
    let r = flow('verify');
    assert.equal(r.code, 3); assert.match(r.out, /AC-01: cited file missing/); assert.match(r.out, /AC-02: no evidence/);
    w('log/run.txt', 'ok 2 tests\n');
    w('log/rg.txt', 'NOT red/green:\n- passes on the base\n');
    w('EVIDENCE.md', '## AC-01\nResult: pass\nShown by: `log/run.txt`\n\n## AC-02\nResult: pass\nRedgreen: `log/rg.txt`\n');
    r = flow('verify');
    assert.equal(r.code, 1); assert.match(r.out, /NOT red\/green/);
    w('log/rg.txt', 'red/green: fails on the base on an assertion, passes with the fix\n');
    assert.equal(flow('verify').code, 0);
    w('EVIDENCE.md', '## AC-01\nResult: fail\nShown by: `log/run.txt`\n\n## AC-02\nResult: pass\nRedgreen: `log/rg.txt`\n');
    assert.equal(flow('verify').code, 1);
  });
  t('eval: a case whose evidence did not run is INCOMPLETE, apart from FAIL, with its own exit code', () => {
    const cases = join(root, 'cases.jsonl');
    writeFileSync(cases, [
      JSON.stringify({ id: 'ok', cmd: 'echo ok', expect: { contains: ['ok'] } }),
      JSON.stringify({ id: 'not-run', cmd: 'echo "did NOT run"; exit 3', expect: { exit: 0 } }),
      JSON.stringify({ id: 'no-key', cmd: 'echo "no key, skipped"', expect: { contains: ['done'], incomplete_if: 'no key' } })].join('\n') + '\n');
    let r = spawnSync('node', [EVAL, cases], { encoding: 'utf8' });
    assert.equal(r.status, 3, r.stdout); assert.match(r.stdout, /INCOMPLETE not-run/); assert.match(r.stdout, /INCOMPLETE no-key/);
    assert.match(r.stdout, /1\/3 passed · 2 incomplete/);
    writeFileSync(cases, readFileSync(cases, 'utf8') + JSON.stringify({ id: 'bad', cmd: 'echo no', expect: { contains: ['yes'] } }) + '\n');
    r = spawnSync('node', [EVAL, cases], { encoding: 'utf8' });
    assert.equal(r.status, 1); assert.match(r.stdout, /FAIL bad/);
  });
  console.log(`flow-check test: ${n}/${n} pass`);
} finally { rmSync(root, { recursive: true, force: true }); }
