// tools/queue.mjs promises, one scenario per run, each in a throwaway git repo whose main checkout holds the tools the
// queue calls (queue, flow-check, task-file, verify-run, and a stub review card: pass with STUB_CARD=pass, else it fails
// with a reason; it saves its argv to card-args.json), the guard files pick requires, and a stub QUEUE_RUNNER that only
// writes a file. Verbs that need a person run on a pseudo-terminal that types the answer.
// Prints "<scenario>: ok" or each broken promise; exit 1 when one broke.
//   node evals/fixtures/queue/run.mjs <scenario>   (add ready pick concurrent dry done-rework review accept log snapshot
//                                                   gate-copy brief verify people pick-guard lock block-live root)
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scenario = process.argv[2];
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const box = realpathSync(mkdtempSync(join(tmpdir(), 'queue-')));
const P = join(box, 'p'), RUNS = join(box, 'runs'), CARD_ARGS = join(box, 'card-args.json');
const QUEUE = join(P, 'tools', 'queue.mjs');
mkdirSync(join(P, 'tools'), { recursive: true });
mkdirSync(RUNS);
for (const f of ['queue.mjs', 'flow-check.mjs', 'task-file.mjs', 'verify-run.mjs']) copyFileSync(join(repo, 'tools', f), join(P, 'tools', f));
writeFileSync(join(P, 'tools', 'review-card.mjs'), `import { writeFileSync } from 'node:fs';
const dir = process.argv[2];
writeFileSync(${JSON.stringify(CARD_ARGS)}, JSON.stringify(process.argv.slice(2)));
if (process.env.STUB_CARD === 'pass') { writeFileSync(dir + '/REVIEW-CARD.md', '# Card\\nDiff: 2 files changed, 3 insertions(+)\\n'); console.log('card ok'); }
else { writeFileSync(dir + '/REVIEW-CARD.md', '# Card\\nNot for review\\n'); console.log('not for review: verify receipt missing'); process.exit(1); }
`);
mkdirSync(join(P, 'hooks')); writeFileSync(join(P, 'hooks', 'protect-guard.mjs'), '// stub\n');
mkdirSync(join(P, '.claude')); writeFileSync(join(P, '.claude', 'settings.json'), '{}\n');
writeFileSync(join(P, '.gitignore'), 'tasks/\nlog/\n.worktrees/\n');
const gitEnv = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const gIn = (cwd, ...a) => spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8', env: { ...process.env, ...gitEnv } });
const g = (...a) => gIn(P, ...a);
g('init', '-q', '-b', 'main');
writeFileSync(join(P, 'README'), 'x\n');
g('add', '-A'); g('commit', '-qm', 'base');

const env = { ...process.env, ...gitEnv, QUEUE_ROOT: '', QUEUE_SLOTS: '', QUEUE_LOCK_STALE_MS: '', QUEUE_BY: 'tester', QUEUE_RUNNER: `echo {key} > ${RUNS}/{key}; test -d {worktree}` };
const Q = (args, extra = {}, cwd = P, tool = QUEUE) => {
  const r = spawnSync(process.execPath, [tool, ...args], { cwd, encoding: 'utf8', env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'], input: '' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const status = (k) => readFileSync(join(P, 'tasks', k, 'STATUS'), 'utf8').trim();
const started = () => readdirSync(join(P, 'tasks')).filter((k) => status(k) === 'started').sort();
const logOf = () => readFileSync(join(P, 'log/queue.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const cardArgs = () => (existsSync(CARD_ARGS) ? JSON.parse(readFileSync(CARD_ARGS, 'utf8')) : []);
const snap = (k) => join(P, 'log', 'queue', 'tasks', `${k}.md`);
const wrong = [];
const expect = (ok, msg) => { if (!ok) wrong.push(msg); };
const addReady = (k, edits, priority = 'normal', verify = 'true') => {
  Q(['add', k, `Task ${k}`, '--goal', 'Change one thing.', '--edits', edits, '--priority', priority, ...(verify ? ['--verify', verify] : [])]);
  const r = Q(['ready', k]);
  if (r.code !== 0) wrong.push(`setup: ready ${k} exit ${r.code}: ${r.out}`);
};
const commitIn = (wt, file, text, msg) => { writeFileSync(join(wt, file), text); gIn(wt, 'add', '-A'); gIn(wt, 'commit', '-qm', msg); };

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
/** A person at a terminal: runs the queue on a pseudo-terminal and types `typed`. */
const T = (args, typed) => {
  const r = spawnSync('python3', ['-I', '-c', PTY, process.execPath, QUEUE, ...args], { cwd: P, env, encoding: 'utf8', input: typed });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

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
    expect(Q(['add', 'T-2', 'Y', '--goal', 'g', '--edits', 'a', '--verify', 'npm test']).code === 0 && /^Verify: npm test$/m.test(readFileSync(join(P, 'tasks/T-2/TASK.md'), 'utf8')), '--verify not written as a Verify line');
    expect(Q(['add', 'T-1', 'again', '--goal', 'g', '--edits', 'a']).code === 1, 'an existing KEY was not refused with exit 1');
    expect(Q(['frobnicate']).code === 2, 'unknown command not exit 2');
  },
  ready() {
    // The gate: a clear task passes and is frozen (snapshot + its sha256 in the log); a vague one stays draft.
    Q(['add', 'T-1', 'Fix login', '--goal', 'The sign-in form rejects an empty password with the message "Password required".', '--edits', 'src/login.js']);
    const r = Q(['ready', 'T-1']);
    expect(r.code === 0 && status('T-1') === 'ready', `clear task: exit ${r.code}, ${status('T-1')}: ${r.out}`);
    const text = readFileSync(join(P, 'tasks/T-1/TASK.md'));
    expect(existsSync(snap('T-1')) && readFileSync(snap('T-1')).equals(text), 'no snapshot log/queue/tasks/T-1.md equal to TASK.md');
    const line = logOf().filter((l) => l.to === 'ready').at(-1);
    expect(line?.sha256 === createHash('sha256').update(text).digest('hex'), `ready log line has no sha256 of the snapshot: ${JSON.stringify(line)}`);
    Q(['add', 'T-2', 'Improve stuff', '--goal', 'Make things better and faster etc.', '--edits', 'src/**']);
    const v = Q(['ready', 'T-2']);
    expect(v.code === 1 && status('T-2') === 'draft' && !existsSync(snap('T-2')), `vague task: exit ${v.code}, ${status('T-2')}`);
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
    T(['block', 'T-3', 'needs a decision'], 'T-3\n');
    Q(['pick', '--slots', '2']);
    expect(status('T-2') === 'ready' && started().join(',') === 'T-1', 'T-2 started beside T-1 after a slot freed');
    expect(Q(['pick', '--slots', 'x']).code === 2, 'bad --slots not exit 2');
  },
  async concurrent() {
    for (let i = 1; i <= 6; i++) addReady(`T-${i}`, `area${i}/**`);
    const one = () => new Promise((res) => spawn(process.execPath, [QUEUE, 'pick'], { cwd: P, env: { ...env, QUEUE_SLOTS: '2' }, stdio: 'ignore' }).on('exit', res));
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
    commitIn(wt, 'work.txt', 'first try\n', 'first try');
    const d = Q(['done', 'T-1']);
    expect(d.code === 1 && status('T-1') === 'rework', `failing card: exit ${d.code}, ${status('T-1')}: ${d.out}`);
    expect(/a person .*ready T-1.*rework T-1/.test(d.out) && /done again is refused/.test(d.out), `rework message does not name the next step (ready/rework by a person): ${d.out}`);
    const rv = readFileSync(join(P, 'tasks/T-1/REVIEW.md'), 'utf8');
    expect(/sent back by gate/.test(rv) && /verify receipt missing/.test(rv), `REVIEW.md: ${rv}`);
    expect(!existsSync(join(P, 'log/queue/claim-T-1')), 'slot not freed');
    expect(Q(['rework', 'T-1']).code === 2, 'rework without a note not exit 2');
    const w = T(['rework', 'T-1', 'Add the missing receipt.', '--by', 'alice'], 'T-1\n');
    expect(w.code === 0 && status('T-1') === 'ready', `rework: exit ${w.code}, ${status('T-1')}: ${w.out}`);
    expect(/sent back by alice\nAdd the missing receipt\./.test(readFileSync(join(P, 'tasks/T-1/REVIEW.md'), 'utf8')), 'human note not in REVIEW.md');
    Q(['pick']);
    expect(status('T-1') === 'started', 'not picked again');
    expect(g('-C', wt, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim() === 'task/T-1' && existsSync(join(wt, 'work.txt')), 'earlier work not on the branch');
    const ok = Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    expect(ok.code === 0 && status('T-1') === 'review', `passing card: exit ${ok.code}, ${status('T-1')}: ${ok.out}`);
    const a = cardArgs();
    const base = logOf().filter((l) => l.to === 'started' && l.base).at(-1)?.base;
    expect(a[0] === join(P, 'tasks/T-1') && a[a.indexOf('--base') + 1] === base && a[a.indexOf('--repo') + 1] === wt
      && a.slice(a.indexOf('--verify-args')).join(' ') === '--verify-args -- /bin/sh -c true', `card args: ${a.join(' ')}`);
    expect(Q(['done', 'T-1']).code === 1, 'done on a task in review not refused');
  },
  review() {
    addReady('T-1', 'a/**'); addReady('T-2', 'b/**'); addReady('T-3', 'c/**');
    Q(['pick', '--slots', '3']);
    for (const k of ['T-1', 'T-2']) commitIn(join(P, '.worktrees', k), 'w.txt', 'w\n', 'work');
    Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    Q(['done', 'T-2']);
    T(['block', 'T-3', 'waits for the API key'], 'T-3\n');
    const r = Q(['review']);
    expect(/^T-1\s+Task T-1\s+tasks\/T-1\/REVIEW-CARD\.md\s+Diff: 2 files changed/m.test(r.out), `no review row for T-1: ${r.out}`);
    expect(/T-2 rework: not for review: verify receipt missing/.test(r.out), `rework reason missing: ${r.out}`);
    expect(/T-3 blocked: waits for the API key/.test(r.out), 'blocked reason missing');
    expect(!/^T-2\s+Task T-2\s+tasks/m.test(r.out), 'a rework task listed as in review');
  },
  accept() {
    addReady('T-1', 'a/**');
    Q(['pick']);
    expect(Q(['accept', 'T-1']).code === 1, 'accept on a started task not refused');
    const wt = join(P, '.worktrees/T-1');
    commitIn(wt, 'w.txt', 'w\n', 'work');
    Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    const r = Q(['accept', 'T-1']);
    expect(r.code === 1 && /not a terminal/.test(r.out) && status('T-1') === 'review', `accept without a TTY: exit ${r.code}, ${status('T-1')}`);
    commitIn(wt, 'late.txt', 'x\n', 'after the card');
    const m = Q(['accept', 'T-1']);
    expect(m.code === 1 && /moved since its card/.test(m.out) && /rework T-1/.test(m.out) && !/done again/.test(m.out), `commit after the card not refused with "use rework": ${m.out}`);
    writeFileSync(join(P, 'tasks/T-1/STATUS'), 'started\n'); // setup: a new card for the new head
    Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    const no = T(['accept', 'T-1'], 'T-2\n');
    expect(no.code === 1 && status('T-1') === 'review', `wrong KEY typed: exit ${no.code}, ${status('T-1')}`);
    const yes = T(['accept', 'T-1'], 'T-1\n');
    expect(yes.code === 0 && status('T-1') === 'accepted' && /git merge --no-ff task\/T-1/.test(yes.out), `person accepts: exit ${yes.code}, ${status('T-1')}: ${yes.out}`);
    expect(g('rev-parse', 'HEAD').stdout.trim() === g('rev-parse', 'main').stdout.trim() && !/after the card/.test(g('log', '--oneline', 'main').stdout), 'accept merged something');
  },
  log() {
    addReady('T-1', 'a/**');
    Q(['pick']);
    Q(['done', 'T-1']);
    const lines = logOf();
    expect(lines.map((l) => `${l.from}>${l.to}`).join(' ') === 'none>draft draft>ready ready>started started>rework', `transitions: ${lines.map((l) => `${l.from}>${l.to}`).join(' ')}`);
    expect(lines.every((l) => ['at', 'key', 'from', 'to', 'by', 'reason'].every((f) => f in l) && l.key === 'T-1'), 'a log line misses a field');
    expect(lines[2].base === g('rev-parse', 'HEAD').stdout.trim(), `started line has no base sha of the main checkout: ${JSON.stringify(lines[2])}`);
  },
  snapshot() {
    // TASK.md is frozen at ready: edits after it change neither pick (Edits, Priority) nor done (Verify) nor the card.
    addReady('T-1', 'src/a/**', 'low');
    Q(['add', 'T-2', 'Task T-2', '--goal', 'Change one thing.', '--edits', 'docs/**']);
    writeFileSync(join(P, 'tasks/T-2/TASK.md'), '# Task T-2\nGoal: Change one thing.\nEdits: docs/**\nEdits: ./src/a/x.js\nPriority: low\nVerify: true\n');
    Q(['ready', 'T-2']);
    writeFileSync(join(P, 'tasks/T-1/TASK.md'), '# Task T-1\nGoal: Change one thing.\nEdits: other/**\nPriority: high\nVerify: false\n');
    const r = Q(['pick', '--slots', '2']);
    expect(started().join(',') === 'T-1' && /waits T-2/.test(r.out), `T-2's second Edits line (./src/a/x.js) overlaps T-1's frozen src/a/**: started ${started()}: ${r.out}`);
    commitIn(join(P, '.worktrees/T-1'), 'src.txt', 'w\n', 'work');
    const d = Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    expect(d.code === 0 && status('T-1') === 'review', `done ran the edited Verify (false), not the frozen one: exit ${d.code}: ${d.out}`);
    const a = cardArgs();
    expect(a[a.indexOf('--task') + 1] === snap('T-1'), `card not given the snapshot: ${a.join(' ')}`);
  },
  'gate-copy'() {
    addReady('T-1', 'a/**');
    Q(['pick']);
    const copy = join(P, '.worktrees/T-1/tools/queue.mjs');
    for (const args of [['done', 'T-1'], ['ready', 'T-1'], ['block', 'T-1', 'x'], ['rework', 'T-1', 'x'], ['accept', 'T-1']]) {
      const r = Q(args, { STUB_CARD: 'pass' }, join(P, '.worktrees/T-1'), copy);
      expect(r.code === 1 && /run the main checkout's queue\.mjs/.test(r.out), `${args[0]} from the worktree's copy not refused: exit ${r.code}: ${r.out}`);
    }
    expect(status('T-1') === 'started', `the worktree copy moved the task to ${status('T-1')}`);
    expect(Q(['status', 'T-1'], {}, join(P, '.worktrees/T-1'), copy).code === 0, 'status from the worktree copy refused');
  },
  brief() {
    mkdirSync(join(P, 'workers', 'phone'), { recursive: true });
    writeFileSync(join(P, 'workers/phone/delegate.sh'), `#!/bin/sh\nprintf '%s' "$3" > ${RUNS}/brief\n`);
    chmodSync(join(P, 'workers/phone/delegate.sh'), 0o755);
    addReady('T-1', 'a/**');
    Q(['pick'], { QUEUE_RUNNER: '' });
    const b = existsSync(join(RUNS, 'brief')) ? readFileSync(join(RUNS, 'brief'), 'utf8') : '';
    expect(b.includes(`node ${QUEUE} done T-1`), `brief does not name the main checkout's queue.mjs by its absolute path: ${b}`);
    expect(/optional/.test(b) && /done runs the task's Verify command \(true\) itself/.test(b), 'brief does not say verify-run is optional because done runs Verify');
    expect(/queue ready T-1 or queue rework T-1/.test(b) && /not done again/.test(b), 'brief does not say a rework needs a person, not done again');
    expect(b.includes(snap('T-1')), 'brief does not point at the frozen task');
  },
  verify() {
    // (a) no Verify and no ./verify in the base: refused.
    addReady('T-1', 'a/**', 'normal', '');
    Q(['pick']);
    commitIn(join(P, '.worktrees/T-1'), 'w.txt', 'w\n', 'work');
    const a = Q(['done', 'T-1'], { STUB_CARD: 'pass' });
    expect(a.code === 1 && /no Verify in TASK\.md and no \.\/verify/.test(a.out), `no verify command not refused: ${a.out}`);
    // (b) the base commit's ./verify runs, not the worktree's rewritten one, and no receipt the agent made counts.
    writeFileSync(join(P, 'verify'), '#!/bin/sh\ntest -f marker\n'); chmodSync(join(P, 'verify'), 0o755);
    g('add', '-A'); g('commit', '-qm', 'verify');
    addReady('T-2', 'b/**', 'normal', '');
    Q(['pick', '--slots', '3']);
    const wt = join(P, '.worktrees/T-2');
    commitIn(wt, 'verify', '#!/bin/sh\nexit 0\n', 'easier verify');
    spawnSync(process.execPath, [join(P, 'tools/verify-run.mjs'), join(P, 'tasks/T-2'), '--repo', wt, '--', 'true'], { encoding: 'utf8' });
    const b = Q(['done', 'T-2'], { STUB_CARD: 'pass' });
    expect(b.code === 1 && status('T-2') === 'rework' && /verify: a verify command failed/.test(b.out), `the base ./verify (fails: no marker) did not decide: ${b.out}`);
    // (c) a Verify command that commits: the branch moved while it was checked.
    addReady('T-3', 'c/**', 'normal', 'git commit --allow-empty -qm sneaky');
    Q(['pick', '--slots', '3']);
    const c = Q(['done', 'T-3'], { STUB_CARD: 'pass' });
    expect(c.code === 1 && /branch moved while it was checked/.test(c.out), `a moved branch not refused: ${c.out}`);
    const line = logOf().filter((l) => l.key === 'T-3').at(-1);
    expect(line.head === g('rev-parse', 'task/T-3~1').stdout.trim(), `head logged is not the one read before verify: ${JSON.stringify(line)}`);
  },
  people() {
    Q(['add', 'T-1', 'Task T-1', '--goal', 'Change one thing.', '--edits', 'a/**', '--verify', 'true', '--by', 'mallory']);
    expect(logOf()[0].by === 'tester', `--by honoured without a terminal: ${logOf()[0].by}`);
    expect(Q(['ready', 'T-1']).code === 0, 'ready from draft refused without a terminal');
    Q(['pick']);
    const bl = Q(['block', 'T-1', 'x']);
    expect(bl.code === 1 && /not a terminal/.test(bl.out) && status('T-1') === 'started', `block without a terminal: exit ${bl.code}, ${status('T-1')}`);
    Q(['done', 'T-1']);
    expect(status('T-1') === 'rework', 'setup: done did not send it to rework');
    const re = Q(['rework', 'T-1', 'note']);
    expect(re.code === 1 && /not a terminal/.test(re.out) && status('T-1') === 'rework', `rework without a terminal: exit ${re.code}, ${status('T-1')}`);
    const rd = Q(['ready', 'T-1']);
    expect(rd.code === 1 && /not a terminal/.test(rd.out) && status('T-1') === 'rework', `ready from rework without a terminal: exit ${rd.code}, ${status('T-1')}`);
    const ok = T(['block', 'T-1', 'waits', '--by', 'alice'], 'T-1\n');
    expect(ok.code === 0 && status('T-1') === 'blocked' && logOf().at(-1).by === 'alice', `person blocks: exit ${ok.code}: ${ok.out}`);
    const back = T(['ready', 'T-1'], 'T-1\n');
    expect(back.code === 0 && status('T-1') === 'ready', `person readies a blocked task: exit ${back.code}: ${back.out}`);
  },
  'pick-guard'() {
    g('rm', '-q', 'hooks/protect-guard.mjs'); g('commit', '-qm', 'no guard');
    addReady('T-1', 'a/**');
    Q(['pick']);
    const last = logOf().at(-1);
    expect(status('T-1') === 'blocked' && /hooks\/protect-guard\.mjs/.test(last.reason), `worktree without the guard not blocked: ${status('T-1')}: ${last.reason}`);
    expect(!readdirSync(RUNS).length && !existsSync(join(P, 'log/queue/claim-T-1')), 'runner launched or claim kept');
  },
  async lock() {
    // Each worktree add ages the lock by 40 s (a git hook moves its mtime back), as a slow add would. Two adds make it
    // look 80 s old unless pick refreshes it before each add; a second pick then steals it and starts a third task.
    for (let i = 1; i <= 4; i++) addReady(`T-${i}`, `area${i}/**`);
    writeFileSync(join(P, '.git/hooks/post-checkout'), `#!/bin/sh
node -e 'const fs=require("fs"),l=process.argv[1];try{const s=fs.statSync(l);fs.utimesSync(l,s.atime,new Date(s.mtimeMs-40000))}catch{}' ${JSON.stringify(join(P, 'log/queue/pick.lock'))}
sleep 1
`);
    chmodSync(join(P, '.git/hooks/post-checkout'), 0o755);
    const one = () => new Promise((res) => spawn(process.execPath, [QUEUE, 'pick'], { cwd: P, env: { ...env, QUEUE_SLOTS: '2' }, stdio: 'ignore' }).on('exit', res));
    const first = one();
    await new Promise((r) => setTimeout(r, 400));
    await Promise.all([first, one()]);
    const moves = logOf().filter((l) => l.to === 'started' || l.from === 'ready').map((l) => `${l.key}>${l.to}`);
    expect(started().length === 2 && moves.length === 2 && moves.every((m) => m.endsWith('>started')), `started ${started().join(',')}, moves ${moves.join(' ')}: want 2 starts (the lock was taken from a pick still adding worktrees)`);
  },
  'block-live'() {
    addReady('T-1', 'a/**');
    Q(['pick']);
    const b = T(['block', 'T-1', 'wrong approach'], 'T-1\n');
    expect(b.code === 0 && /not stopped/.test(b.out), `block of a started task does not say the agent keeps running: ${b.out}`);
    expect(existsSync(join(P, 'log/queue/claim-T-1')), 'claim of a still running session was removed');
    Q(['pick']);
    expect(existsSync(join(P, 'log/queue/claim-T-1')), 'pick removed the claim of a blocked task');
    const no = T(['ready', 'T-1'], 'T-1\n');
    expect(no.code === 1 && status('T-1') === 'blocked' && /claim-T-1 still exists/.test(no.out), `ready while the claim exists: exit ${no.code}: ${no.out}`);
    const yes = T(['ready', 'T-1'], 'T-1 stopped\n');
    expect(yes.code === 0 && status('T-1') === 'ready' && !existsSync(join(P, 'log/queue/claim-T-1')), `ready after "T-1 stopped": exit ${yes.code}: ${yes.out}`);
  },
  root() {
    // A linked worktree of a --separate-git-dir repo: no way to the main checkout, refused.
    const S = join(box, 's');
    gIn(box, 'init', '-q', '-b', 'main', `--separate-git-dir=${join(box, 's.gitdir')}`, S);
    writeFileSync(join(S, 'a'), 'a\n'); gIn(S, 'add', '-A'); gIn(S, 'commit', '-qm', 'a');
    gIn(S, 'worktree', 'add', '-q', join(box, 'swt'), '-b', 'w');
    const s = Q(['status'], {}, join(box, 'swt'));
    expect(s.code === 1 && /cannot find the main checkout/.test(s.out), `separate git dir worktree: exit ${s.code}: ${s.out}`);
    expect(Q(['status'], {}, S).code === 0, 'the separate-git-dir main checkout itself refused');
    // A linked worktree of a submodule: the submodule's checkout (core.worktree) is the main checkout.
    const sup = join(box, 'sup');
    mkdirSync(sup); gIn(sup, 'init', '-q', '-b', 'main');
    gIn(sup, 'submodule', 'add', '-q', P, 'm'); gIn(sup, 'commit', '-qm', 'sub');
    gIn(join(sup, 'm'), 'worktree', 'add', '-q', join(box, 'mwt'), '-b', 'w');
    const m = Q(['add', 'T-5', 'x', '--goal', 'g', '--edits', 'a'], {}, join(box, 'mwt'));
    expect(m.code === 0 && existsSync(join(sup, 'm/tasks/T-5/TASK.md')) && !existsSync(join(box, 'mwt/tasks')), `submodule worktree: tasks not in the submodule checkout: exit ${m.code}: ${m.out}`);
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
