// Checks of tools/flow-check.mjs, hooks/boundary-guard.mjs and the INCOMPLETE verdict of tools/eval.mjs, in a
// throwaway folder: each gate passes, fails and is incomplete where it should, the edit boundary refuses and allows.
//   node tools/flow-check.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readyProblems } from './flow-check.mjs';
import { parseTask } from './task-file.mjs';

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
const SPEC = '## Acceptance criteria\n- AC-01: an empty day shows 0\n- AC-02: a refund counts once [error]\n\n## Interface\n- Kind: ui\n\n' +
  '## Decisions\n- D-01: sum on read because days are few instead of a nightly table · record: docs/d1.md\n\n## Risks\n- R-01: a refund split in two → AC-02\n';
const PLAN = '## Step 1: totals\nACs: AC-01, AC-02\nEdits: src/report/**, test/report.test.js\nTest: test/report.test.js\nWave: 1\n\n' +
  '## Step 2: screen\nACs: AC-01\nEdits: src/ui/report/**, test/ui.test.js\nTest: test/ui.test.js\nWave: 2\nDepends: 1\n';
const REVIEW = '\nBuilt by: main session\n\n## Review\nBy: critic agent\nVerdict: pass\n';
let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${n} ${name}`); };

try {
  cpSync(join(here, '..', 'templates', 'task-flow'), task, { recursive: true });
  mkdirSync(join(root, 'docs')); writeFileSync(join(root, 'docs', 'd1.md'), '# D1\n');
  t('the untouched templates pass no gate', () => {
    assert.equal(flow('story').code, 1);
    assert.equal(flow('spec').code, 1);
    assert.equal(flow('plan').code, 1);
    assert.equal(flow('verify').code, 3);
  });
  t('ready: the TASK.md template is INCOMPLETE; readyProblems flags vague words and keeps the commented example out', () => {
    const r = flow('ready');
    assert.equal(r.code, 1, 'the untouched SPEC.md template holds TODO'); assert.match(r.out, /INCOMPLETE no "Goal:" line/);
    assert.doesNotMatch(r.out, /Open question/, 'the commented Open/Answer example is not a field');
    const ok = '# Totals\nGoal: a day with no refunds shows 0.\nEdits: src/report/**\n';
    assert.deepEqual(readyProblems(ok).filter((l) => l.v !== 'PASS'), []);
    const bad = readyProblems(ok.replace('shows 0.', 'shows 0, etc.\nand loads quickly'));
    assert.deepEqual(bad.map((l) => l.msg.match(/TASK.md:(\d) vague word "(\w+)"/)?.slice(1).join(' ')).filter(Boolean), ['2 etc', '3 quickly']);
    assert.ok(bad.every((l) => l.v === 'PASS' || /Fix: /.test(l.msg)));
    assert.equal(readyProblems(ok.replace('shows 0', 'shows 0 for some days'), '- AC-01: someone sees a todo list').filter((l) => l.v === 'FAIL').length, 1);
  });
  t('task-file: parseTask returns the fields queue and review-card act on', () => {
    const p = parseTask('# Totals\n**Goal:** a day with no refunds shows 0.\n- Edits: `./src/report/**`, {a,b}.js\nEdits: test/r.test.js\n' +
      'Verify: `npm test`\nOpen question: partial refunds?\nAnswer: yes\nOpen: currency?\nAnswer: ?\n<!-- Edits: secret/** -->\n');
    assert.deepEqual(Object.keys(p), ['title', 'goal', 'edits', 'priority', 'verify', 'open', 'problems']);
    assert.equal(p.title, 'Totals'); assert.equal(p.goal, 'a day with no refunds shows 0.');
    assert.deepEqual(p.edits, ['src/report/**', '{a,b}.js', 'test/r.test.js']);
    assert.equal(p.priority, 'normal'); assert.equal(p.verify, 'npm test');
    assert.deepEqual(p.open, [{ q: 'partial refunds?', answer: 'yes' }, { q: 'currency?', answer: null }]);
    assert.deepEqual(p.problems.map((x) => [x.level, x.line, x.field]), [['INCOMPLETE', 8, 'open']]);
  });
  t('story: who, what, why and out of scope answered passes; no boundary fails', () => {
    w('STORY.md', '- Who: a shop owner\n- What: sees refunds per day\n- Why: refunds are checked by hand today\n');
    assert.match(flow('story').out, /no "Out of scope:" line/);
    w('STORY.md', '- Who: a shop owner\n- What: sees refunds per day\n- Why: refunds are checked by hand today\n- Out of scope: export\n');
    assert.equal(flow('story').code, 0);
  });
  t('spec: a repeated AC id fails, unique ids pass', () => {
    w('SPEC.md', '- AC-01: an empty day shows 0\n- AC-01: a refund counts once\n');
    assert.match(flow('spec').out, /AC-01 appears twice/);
    w('SPEC.md', SPEC);
    assert.equal(flow('spec').code, 0, flow('spec').out);
  });
  t('spec: a used interface needs a failure-path AC; decisions need a reason and the option not taken; risks need an AC', () => {
    w('SPEC.md', SPEC.replace(' [error]', ''));
    assert.match(flow('spec').out, /Kind: ui is used by people or programs/);
    w('SPEC.md', SPEC.replace(' instead of a nightly table', ''));
    assert.match(flow('spec').out, /D-01 names no option it did not take/);
    w('SPEC.md', SPEC.replace('because', 'as'));
    assert.match(flow('spec').out, /D-01 gives no reason/);
    w('SPEC.md', SPEC.replace('· record: docs/d1.md', '· record: docs/gone.md'));
    assert.match(flow('spec').out, /cites docs\/gone.md, which does not exist/);
    w('SPEC.md', SPEC.replace('→ AC-02', '→ AC-07'));
    assert.match(flow('spec').out, /R-01 names AC-07/);
    w('SPEC.md', SPEC.replace('## Interface\n- Kind: ui\n', ''));
    assert.match(flow('spec').out, /no "## Interface"/);
    w('SPEC.md', SPEC);
  });
  t('plan: an AC with no step, a step naming an unknown AC, a step with no Edits all fail', () => {
    w('PLAN.md', '## Step 1: totals\nACs: AC-01, AC-09\nEdits: src/report/**\n\n## Step 2: docs\nACs: AC-01\n');
    const r = flow('plan');
    assert.equal(r.code, 1);
    assert.match(r.out, /AC-02 has no step/); assert.match(r.out, /AC-09, which SPEC.md does not have/); assert.match(r.out, /Step 2 has no "Edits:"/);
    w('PLAN.md', PLAN);
    assert.equal(flow('plan').code, 0, flow('plan').out);
  });
  t('plan: one wave never shares a file, dependencies sit in an earlier wave, each step writes its own test', () => {
    w('PLAN.md', PLAN + '\n## Step 3: more\nACs: AC-01\nEdits: src/report/day/**\nTest: none: refactor only\nWave: 1\n');
    assert.match(flow('plan').out, /Steps 1 and 3 share wave 1/);
    w('PLAN.md', PLAN.replace('Wave: 2', 'Wave: 1'));
    assert.match(flow('plan').out, /a dependency belongs to an earlier wave/);
    w('PLAN.md', PLAN.replace('Test: test/report.test.js', 'Test: test/other.test.js'));
    assert.match(flow('plan').out, /is outside its Edits/);
    w('PLAN.md', PLAN.replace('Test: test/ui.test.js', 'Test: none'));
    assert.match(flow('plan').out, /needs a reason/);
    w('PLAN.md', PLAN);
  });
  t('implement: a step starts only on a passing plan, after its dependencies, and writes the boundary', () => {
    assert.equal(flow('implement', '--step', '7').code, 1);
    assert.match(flow('implement', '--step', '2').out, /depends on Step 1, not finished yet/);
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
    assert.equal(flow('implement', '--step', '2').code, 0, 'step 1 finished, so step 2 may start');
    assert.equal(flow('implement', '--done').code, 0);
  });
  t('verify: missing evidence is INCOMPLETE, a failing AC is FAIL, cited files and red/green make PASS', () => {
    w('EVIDENCE.md', '## AC-01\nResult: pass\nShown by: `log/run.txt`\n');
    let r = flow('verify');
    assert.equal(r.code, 3); assert.match(r.out, /AC-01: cited file missing/); assert.match(r.out, /AC-02: no evidence/);
    w('log/run.txt', 'ok 2 tests\n');
    w('log/rg.txt', 'NOT red/green:\n- passes on the base\n');
    w('EVIDENCE.md', '## AC-01\nResult: pass\nShown by: `log/run.txt`\n\n## AC-02\nResult: pass\nRedgreen: `log/rg.txt`\n' + REVIEW);
    r = flow('verify');
    assert.equal(r.code, 1); assert.match(r.out, /NOT red\/green/);
    w('log/rg.txt', 'red/green: fails on the base on an assertion, passes with the fix\n');
    assert.equal(flow('verify').code, 0, flow('verify').out);
    w('EVIDENCE.md', '## AC-01\nResult: fail\nShown by: `log/run.txt`\n\n## AC-02\nResult: pass\nRedgreen: `log/rg.txt`\n' + REVIEW);
    assert.equal(flow('verify').code, 1);
  });
  t('verify: the review is by someone other than the builder; no review or an unfinished step is INCOMPLETE', () => {
    const ok = '## AC-01\nResult: pass\nShown by: `log/run.txt`\n\n## AC-02\nResult: pass\nRedgreen: `log/rg.txt`\n';
    w('EVIDENCE.md', ok + REVIEW.replace('By: critic agent', 'By: main session'));
    assert.match(flow('verify').out, /the review is by the builder/);
    w('EVIDENCE.md', ok);
    assert.equal(flow('verify').code, 3); assert.match(flow('verify').out, /no "## Review"/);
    w('EVIDENCE.md', ok + REVIEW.replace('Verdict: pass', 'Verdict: incomplete'));
    assert.equal(flow('verify').code, 3);
    w('.progress.json', '{"done":[1]}\n');
    w('EVIDENCE.md', ok + REVIEW);
    assert.match(flow('verify').out, /Step 2 not finished/);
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
