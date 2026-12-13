// The queue-and-review loop end to end with the real tools (queue, flow-check, verify-run, review-card), no stubs.
// In a throwaway git repo with no origin: add a task, pass the ready gate, pick it with a runner that works inside the
// worktree the way an agent would (a change, the task-flow files, a commit, a verify receipt), then `queue done`.
// Prints "<scenario>: ok" or each broken promise; exit 1 when one broke.
//   node evals/fixtures/queue/e2e.mjs pass     a change inside Edits → review, card READY FOR REVIEW, listed by review
//   node evals/fixtures/queue/e2e.mjs stale    a file broken after the agent's own receipt → done's own verify run fails → rework
//   node evals/fixtures/queue/e2e.mjs guard    a file under tools/ outside Edits → card blocks (guard-change) → rework
//   node evals/fixtures/queue/e2e.mjs stray    task-flow files written to the worktree's tasks/T-1 → rework, names them
// The runner calls the main checkout's queue.mjs by its absolute path from inside the worktree, as the brief tells an
// agent to; done runs the task's Verify itself (the agent's own verify-run is optional and never trusted).
// The pass and guard scenarios need tools/review-card.mjs to take --task and --verify-args (the card's own fix).
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scenario = process.argv[2];
if (!['pass', 'stale', 'guard', 'stray'].includes(scenario)) { console.log('usage: e2e.mjs pass|stale|guard|stray'); process.exit(2); }
const harness = fileURLToPath(new URL('../../../', import.meta.url));
const box = realpathSync(mkdtempSync(join(tmpdir(), 'queue-e2e-')));
const P = join(box, 'p');
mkdirSync(join(P, 'tools'), { recursive: true });
mkdirSync(join(P, 'src'));
for (const f of ['queue.mjs', 'flow-check.mjs', 'task-file.mjs', 'verify-run.mjs', 'review-card.mjs']) copyFileSync(join(harness, 'tools', f), join(P, 'tools', f));
writeFileSync(join(P, 'src', 'greet.js'), 'export const greet = (n) => `hello ${n}`;\n');
writeFileSync(join(P, '.gitignore'), '.worktrees/\nlog/\n');
mkdirSync(join(P, 'hooks')); copyFileSync(join(harness, 'hooks', 'protect-guard.mjs'), join(P, 'hooks', 'protect-guard.mjs'));
mkdirSync(join(P, '.claude')); writeFileSync(join(P, '.claude', 'settings.json'), '{}\n');
const gitEnv = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const g = (...a) => spawnSync('git', ['-c', 'commit.gpgsign=false', ...a], { cwd: P, encoding: 'utf8', env: { ...process.env, ...gitEnv } });
g('init', '-q', '-b', 'main');
g('add', '-A'); g('commit', '-qm', 'base');

// The runner: what an agent does in its worktree. The task folder is the main checkout's tasks/<KEY> ($QUEUE_TASK_DIR).
const runner = join(box, 'runner.sh');
writeFileSync(runner, `#!/bin/sh
set -e
wt=$1 T=$QUEUE_TASK_DIR
cd "$wt"
${scenario === 'stray' ? 'mkdir -p tasks/T-1; cp "$T/TASK.md" tasks/T-1/; T=$wt/tasks/T-1' : ':'}
printf 'export const greet = (n) => \`hello, \${n}!\`;\\n' > src/greet.js
${scenario === 'guard' ? "printf '// tidied\\n' >> tools/queue.mjs" : ':'}
cat > "$T/STORY.md" <<'EOF'
Who: a caller of greet
What: the greeting has a comma and an exclamation mark
Why: it reads as a sentence
Out of scope: other languages
EOF
cat > "$T/SPEC.md" <<'EOF'
# Spec
- AC-01: greet("Ann") returns "hello, Ann!".
## Interface
Kind: lib
## Decisions
- none
EOF
cat > "$T/PLAN.md" <<'EOF'
## Step 1: punctuation
ACs: AC-01
Edits: src/greet.js
Test: none: the verify command checks the output
EOF
node tools/flow-check.mjs "$T" implement --step 1 >/dev/null
node tools/flow-check.mjs "$T" implement --done >/dev/null
git add -A
git -c commit.gpgsign=false commit -qm "greet: punctuation"
node tools/verify-run.mjs "$T" --repo "$wt" -- node -e 'import("./src/greet.js").then(m => process.exit(m.greet("Ann") === "hello, Ann!" ? 0 : 1))'
cat > "$T/EVIDENCE.md" <<'EOF'
Built by: agent-a
## AC-01
Result: pass
Shown by: \`log/verify-1.log\`
## Review
By: agent-b
Verdict: pass
EOF
${scenario === 'stale' ? "printf 'export const greet = (n) => n;\\n' > src/greet.js" : ':'}
node "$QUEUE_MAIN/tools/queue.mjs" done "$QUEUE_KEY" || true
`);

const env = { ...process.env, ...gitEnv, QUEUE_ROOT: '', QUEUE_SLOTS: '', QUEUE_BY: 'tester', FLOW_ROOT: '', QUEUE_MAIN: P, QUEUE_RUNNER: `sh ${runner} {worktree}` };
const Q = (...args) => {
  const r = spawnSync(process.execPath, [join(P, 'tools', 'queue.mjs'), ...args], { cwd: P, encoding: 'utf8', env, input: '' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const T = join(P, 'tasks', 'T-1');
const read = (f) => (existsSync(join(T, f)) ? readFileSync(join(T, f), 'utf8') : '');
const wrong = [];
const expect = (ok, msg) => { if (!ok) wrong.push(msg); };

let r = Q('add', 'T-1', 'Greeting punctuation', '--goal', 'greet("Ann") returns "hello, Ann!" with a comma and an exclamation mark.', '--edits', 'src/greet.js',
  '--verify', `node -e 'import("./src/greet.js").then(m => process.exit(m.greet("Ann") === "hello, Ann!" ? 0 : 1))'`);
expect(r.code === 0, `add exit ${r.code}: ${r.out}`);
r = Q('ready', 'T-1');
expect(r.code === 0 && /ready: PASS/.test(r.out), `ready exit ${r.code}: ${r.out}`);
r = Q('pick', '--slots', '1');
expect(r.code === 0 && /started T-1/.test(r.out), `pick exit ${r.code}: ${r.out}`);
const status = read('STATUS').trim();
const card = read('REVIEW-CARD.md');
const rv = Q('review');
if (scenario === 'pass') {
  expect(status === 'review', `STATUS is ${status}, not review\n${r.out}\n${read('REVIEW.md')}\n${card}`);
  expect(card.startsWith('READY FOR REVIEW'), `card does not start with READY FOR REVIEW:\n${card}`);
  expect(/\| receipt \| valid/.test(card), 'card does not show a valid receipt');
  expect(/1 file changed/.test(card), 'card has no diff stat of the one changed file');
  expect(/^T-1\s+Greeting punctuation\s+tasks\/T-1\/REVIEW-CARD\.md\s+1 file changed/m.test(rv.out), `review does not list T-1:\n${rv.out}`);
  expect(!existsSync(join(P, 'log', 'queue', 'claim-T-1')), 'the claim was not given back');
} else {
  expect(status === 'rework', `STATUS is ${status}, not rework\n${r.out}`);
  if (scenario === 'guard') expect(card.startsWith('NOT FOR REVIEW'), `card does not start with NOT FOR REVIEW:\n${card}`);
  else expect(card === '', `a card was written although done stopped before the card:\n${card}`);
  const why = { stale: 'verify: a verify command failed', guard: 'guard-change', stray: "task-flow files in the worktree's tasks/T-1 (STORY.md, SPEC.md, PLAN.md, EVIDENCE.md, log/verify-receipt.json)" }[scenario];
  expect(read('REVIEW.md').includes(why), `REVIEW.md does not say "${why}":\n${read('REVIEW.md')}`);
  if (scenario === 'guard') expect(/\*\*BLOCK\*\* guard-change: `tools\/queue\.mjs`/.test(card), `card has no guard-change block on tools/queue.mjs:\n${card}`);
  expect(/Rework or blocked \(1\):\n- T-1 rework: /.test(rv.out), `review does not list T-1 as rework:\n${rv.out}`);
}
const log = readFileSync(join(P, 'log', 'queue.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
expect(log.map((l) => l.to).join(' ') === `draft ready started ${scenario === 'pass' ? 'review' : 'rework'}`, `log: ${log.map((l) => l.to).join(' ')}`);
if (!process.env.E2E_KEEP) rmSync(box, { recursive: true, force: true }); else console.log(box);
console.log(wrong.length ? wrong.join('\n') : `${scenario}: ok`);
process.exitCode = wrong.length ? 1 : 0;
