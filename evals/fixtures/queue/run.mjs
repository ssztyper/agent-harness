// tools/queue.mjs promises, one scenario per run, each in a throwaway git repo with a copy of the tool beside a stub
// review card (pass: STUB_CARD=pass, else it fails with a reason) and a stub QUEUE_RUNNER that only writes a file.
// Prints "<scenario>: ok" or each broken promise; exit 1 when one broke.
//   node evals/fixtures/queue/run.mjs <add|ready|pick|concurrent|dry|done-rework|review|accept|log>
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scenario = process.argv[2];
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const box = realpathSync(mkdtempSync(join(tmpdir(), 'queue-')));
const H = join(box, 'h'), P = join(box, 'p'), RUNS = join(box, 'runs');
mkdirSync(join(H, 'tools'), { recursive: true });
mkdirSync(RUNS);
for (const f of ['queue.mjs', 'flow-check.mjs', 'task-file.mjs']) copyFileSync(join(repo, 'tools', f), join(H, 'tools', f));
writeFileSync(join(H, 'tools', 'review-card.mjs'), `import { writeFileSync } from 'node:fs';
const dir = process.argv[2];
if (process.env.STUB_CARD === 'pass') { writeFileSync(dir + '/REVIEW-CARD.md', '# Card\\nDiff: 2 files changed, 3 insertions(+)\\n'); console.log('card ok'); }
else { writeFileSync(dir + '/REVIEW-CARD.md', '# Card\\nNot for review\\n'); console.log('not for review: verify receipt missing'); process.exit(1); }
`);
mkdirSync(P);
const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: P, encoding: 'utf8' });
g('init', '-q', '-b', 'main');
writeFileSync(join(P, 'README'), 'x\n');
g('add', '.'); g('commit', '-qm', 'base');

const env = { ...process.env, QUEUE_ROOT: '', QUEUE_SLOTS: '', QUEUE_BY: 'tester', QUEUE_RUNNER: `echo {key} > ${RUNS}/{key}; test -d {worktree}` };
const Q = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [join(H, 'tools', 'queue.mjs'), ...args], { cwd: P, encoding: 'utf8', env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'], input: '' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const status = (k) => readFileSync(join(P, 'tasks', k, 'STATUS'), 'utf8').trim();
const started = () => readdirSync(join(P, 'tasks')).filter((k) => status(k) === 'started').sort();
const wrong = [];
const expect = (ok, msg) => { if (!ok) wrong.push(msg); };
const addReady = (k, edits, priority = 'normal') => {
  Q(['add', k, `Task ${k}`, '--goal', 'Change one thing.', '--edits', edits, '--priority', priority]);
  writeFileSync(join(P, 'tasks', k, 'STATUS'), 'ready\n'); // setup only: the ready gate has its own scenario
};

// Runs argv[1:] on a pseudo-terminal, types stdin into it, prints what it printed, exits with its code.
const PTY = `import os, pty, sys
data = sys.stdin.read().encode()
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
os.write(fd, data)
out = b''
while True:
    try:
        b = os.read(fd, 4096)
    except OSError:
        break
    if not b:
        break
    out += b
sys.stdout.write(out.decode(errors='replace'))
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))`;

const scenarios = {
  add() {
    for (const k of ['t-1', 'T1', 'T-1a', '1-2', 'T-']) expect(Q(['add', k, 'x', '--goal', 'g', '--edits', 'a']).code === 2, `bad KEY ${k} not exit 2`);
    expect(!existsSync(join(P, 'tasks')) || !readdirSync(join(P, 'tasks')).length, 'a bad KEY left a folder');
    expect(Q(['add', 'T-1', 'x', '--goal', 'g']).code === 2, 'missing --edits not exit 2');
    expect(Q(['add', 'T-1', 'x', '--goal', 'g', '--edits', 'a', '--priority', 'urgent']).code === 2, 'bad priority not exit 2');
    const r = Q(['add', 'T-1', 'Fix login', '--goal', 'Users sign in.', '--edits', 'src/a.js, src/b/**', '--priority', 'high']);
    expect(r.code === 0, `add exit ${r.code}: ${r.out}`);
    expect(readFileSync(join(P, 'tasks/T-1/TASK.md'), 'utf8') === '# Fix login\nGoal: Users sign in.\nEdits: src/a.js, src/b/**\nPriority: high\n', 'TASK.md not in the contract format');
    expect(status('T-1') === 'draft', 'STATUS is not draft');
    expect(Q(['add', 'T-1', 'again', '--goal', 'g', '--edits', 'a']).code === 1, 'an existing KEY was not refused with exit 1');
    expect(Q(['frobnicate']).code === 2, 'unknown command not exit 2');
  },
  ready() {
    // Two worlds: before flow-check has a "ready" stage the queue says INCOMPLETE; after, a clear task passes. Either
    // way a vague task never becomes ready.
    Q(['add', 'T-1', 'Fix login', '--goal', 'The sign-in form rejects an empty password with the message "Password required".', '--edits', 'src/login.js']);
    const r = Q(['ready', 'T-1']);
    const noStage = r.code === 1 && /INCOMPLETE/.test(r.out) && status('T-1') === 'draft';
    expect((r.code === 0 && status('T-1') === 'ready') || noStage, `clear task: exit ${r.code}, ${status('T-1')}: ${r.out}`);
    Q(['add', 'T-2', 'Improve stuff', '--goal', 'Make things better and faster etc.', '--edits', 'src/**']);
    const v = Q(['ready', 'T-2']);
    expect(v.code === 1 && status('T-2') === 'draft', `vague task: exit ${v.code}, ${status('T-2')}`);
    expect(Q(['ready', 'T-9']).code === 2, 'unknown task not exit 2');
  },
  pick() {
    addReady('T-1', 'src/a/**', 'high');
    addReady('T-2', 'src/a/x.js', 'high'); // overlaps T-1
    addReady('T-3', 'docs/**', 'low');
    const r = Q(['pick', '--slots', '2']);
    expect(r.code === 0, `pick exit ${r.code}: ${r.out}`);
    const s = started();
    expect(s.length === 2, `started ${s.join(',')}, want 2`);
    expect(!(s.includes('T-1') && s.includes('T-2')), 'both overlapping tasks started');
    expect(s.includes('T-1') && s.includes('T-3'), `priority/order: started ${s.join(',')}, want T-1,T-3`);
    expect(readdirSync(RUNS).sort().join(',') === s.join(','), `runner ran for ${readdirSync(RUNS).join(',')}`);
    expect(g('-C', join(P, '.worktrees/T-1'), 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim() === 'task/T-1', 'no worktree on task/T-1');
    expect(/waits T-2/.test(r.out), 'T-2 not reported as waiting');
    Q(['pick', '--slots', '2']);
    expect(started().length === 2, 'a second pick went over the slots');
    Q(['block', 'T-3', 'needs a decision']);
    Q(['pick', '--slots', '2']);
    expect(status('T-2') === 'ready' && started().join(',') === 'T-1', 'T-2 started beside T-1 after a slot freed');
    expect(Q(['pick', '--slots', 'x']).code === 2, 'bad --slots not exit 2');
  },
  async concurrent() {
    for (let i = 1; i <= 6; i++) addReady(`T-${i}`, `area${i}/**`);
    const one = () => new Promise((res) => spawn(process.execPath, [join(H, 'tools', 'queue.mjs'), 'pick'], { cwd: P, env: { ...env, QUEUE_SLOTS: '2' }, stdio: 'ignore' }).on('exit', res));
    const codes = await Promise.all(Array.from({ length: 6 }, one));
    expect(codes.every((c) => c === 0), `exit codes ${codes}`);
    expect(started().length === 2, `started ${started().join(',')}, want exactly 2`);
    expect(readdirSync(RUNS).length === 2, `runner ran ${readdirSync(RUNS).length} times`);
    expect(!existsSync(join(P, 'log/queue/pick.lock')), 'lock left behind');
  },
  dry() {
    addReady('T-1', 'a/**'); addReady('T-2', 'b/**');
    const r = Q(['pick', '--dry']);
    expect(/would start T-1/.test(r.out) && /would start T-2/.test(r.out), `dry output: ${r.out}`);
    expect(started().length === 0 && !readdirSync(RUNS).length && !existsSync(join(P, '.worktrees')), 'dry run changed something');
  },
  'done-rework'() {
    addReady('T-1', 'src/**');
    Q(['pick']);
    const wt = join(P, '.worktrees/T-1');
    writeFileSync(join(wt, 'work.txt'), 'first try\n');
    g('-C', wt, 'add', '.'); g('-C', wt, 'commit', '-qm', 'first try');
    const d = Q(['done', 'T-1']);
    expect(d.code === 1 && status('T-1') === 'rework', `failing card: exit ${d.code}, ${status('T-1')}`);
    const rv = readFileSync(join(P, 'tasks/T-1/REVIEW.md'), 'utf8');
    expect(/sent back by gate/.test(rv) && /verify receipt missing/.test(rv), `REVIEW.md: ${rv}`);
    expect(!existsSync(join(P, 'log/queue/claim-T-1')), 'slot not freed');
    expect(Q(['rework', 'T-1']).code === 2, 'rework without a note not exit 2');
    const w = Q(['rework', 'T-1', 'Add the missing receipt.', '--by', 'alice']);
    expect(w.code === 0 && status('T-1') === 'ready', `rework: exit ${w.code}, ${status('T-1')}`);
    expect(/sent back by alice\nAdd the missing receipt\./.test(readFileSync(join(P, 'tasks/T-1/REVIEW.md'), 'utf8')), 'human note not in REVIEW.md');
    Q(['pick']);
    expect(status('T-1') === 'started', 'not picked again');
    expect(g('-C', wt, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim() === 'task/T-1' && existsSync(join(wt, 'work.txt')), 'earlier work not on the branch');
    const ok = Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    expect(ok.code === 0 && status('T-1') === 'review', `passing card: exit ${ok.code}, ${status('T-1')}`);
    expect(Q(['done', 'T-1']).code === 1, 'done on a task in review not refused');
  },
  review() {
    addReady('T-1', 'a/**'); addReady('T-2', 'b/**'); addReady('T-3', 'c/**');
    Q(['pick', '--slots', '3']);
    Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    Q(['done', 'T-2']);
    Q(['block', 'T-3', 'waits for the API key']);
    const r = Q(['review']);
    expect(/^T-1\s+Task T-1\s+tasks\/T-1\/REVIEW-CARD\.md\s+Diff: 2 files changed/m.test(r.out), `no review row for T-1: ${r.out}`);
    expect(/T-2 rework: not for review: verify receipt missing/.test(r.out), 'rework reason missing');
    expect(/T-3 blocked: waits for the API key/.test(r.out), 'blocked reason missing');
    expect(!/^T-2\s+Task T-2\s+tasks/m.test(r.out), 'a rework task listed as in review');
  },
  accept() {
    addReady('T-1', 'a/**');
    Q(['pick']);
    expect(Q(['accept', 'T-1']).code === 1, 'accept on a started task not refused');
    Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    const r = Q(['accept', 'T-1']);
    expect(r.code === 1 && /not a terminal/.test(r.out) && status('T-1') === 'review', `accept without a TTY: exit ${r.code}, ${status('T-1')}`);
    const wt = join(P, '.worktrees/T-1');
    writeFileSync(join(wt, 'late.txt'), 'x\n');
    g('-C', wt, 'add', '.'); g('-C', wt, 'commit', '-qm', 'after the card');
    const m = Q(['accept', 'T-1']);
    expect(m.code === 1 && /moved since its card/.test(m.out), `commit after the card not refused: ${m.out}`);
    // A person at a terminal: a pseudo-terminal types the KEY (python3's pty, which the harness requires anyway).
    const tty = (typed) => spawnSync('python3', ['-I', '-c', PTY, process.execPath, join(H, 'tools', 'queue.mjs'), 'accept', 'T-1'],
      { cwd: P, env, encoding: 'utf8', input: typed });
    writeFileSync(join(P, 'tasks/T-1/STATUS'), 'started\n'); // setup: a new card for the new head
    Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    const no = tty('T-2\n');
    expect(no.status === 1 && status('T-1') === 'review', `wrong KEY typed: exit ${no.status}, ${status('T-1')}`);
    const yes = tty('T-1\n');
    expect(yes.status === 0 && status('T-1') === 'accepted' && /git merge --no-ff task\/T-1/.test(yes.stdout), `person accepts: exit ${yes.status}, ${status('T-1')}: ${yes.stdout}${yes.stderr}`);
    expect(g('rev-parse', 'HEAD').stdout.trim() === g('rev-parse', 'main').stdout.trim() && !/after the card/.test(g('log', '--oneline', 'main').stdout), 'accept merged something');
  },
  log() {
    addReady('T-1', 'a/**');
    Q(['pick']);
    Q(['done', 'T-1']);
    const lines = readFileSync(join(P, 'log/queue.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => `${l.from}>${l.to}`).join(' ') === 'none>draft ready>started started>rework', `transitions: ${lines.map((l) => `${l.from}>${l.to}`).join(' ')}`);
    expect(lines.every((l) => ['at', 'key', 'from', 'to', 'by', 'reason'].every((f) => f in l) && l.key === 'T-1'), 'a log line misses a field');
  },
};

try {
  if (!scenarios[scenario]) { console.log(`unknown scenario ${scenario}`); process.exitCode = 2; }
  else {
    await scenarios[scenario]();
    for (const w of wrong) console.log(`WRONG ${w}`);
    console.log(wrong.length ? `${scenario}: ${wrong.length} wrong` : `${scenario}: ok`);
    process.exitCode = wrong.length ? 1 : 0;
  }
} finally { rmSync(box, { recursive: true, force: true }); }
