#!/usr/bin/env node
// The queue-and-review loop: the owner writes short tasks, agents take them as slots free up, each finished task
// waits as one review card, and only a person accepts it. STATUS files and the log are written here and nowhere else
// (hooks/protect-guard.mjs keeps agents' file tools and shell writes off them), so a task's state is what this tool
// decided, not what an agent wrote.
//   node tools/queue.mjs add <KEY> "<title>" --goal "<text>" --edits "<glob>,<glob>" [--priority high|normal|low]
//   node tools/queue.mjs ready <KEY>          gate: tools/flow-check.mjs <task> ready; PASS → ready, else stays draft
//   node tools/queue.mjs pick [--slots N] [--dry]    start ready tasks while fewer than N (--slots, QUEUE_SLOTS, 2) run
//   node tools/queue.mjs done <KEY> [--repo <worktree>]   gate: tools/review-card.mjs; exit 0 → review, else rework
//   node tools/queue.mjs review               tasks waiting for the human (card, diff stat), and rework/blocked ones
//   node tools/queue.mjs accept <KEY> [--by <name>]       a person only; never merges or pushes, prints the commands
//   node tools/queue.mjs rework <KEY> "<note>" [--by <name>]   note to REVIEW.md, back to ready on the same branch
//   node tools/queue.mjs block <KEY> "<reason>"   |   status [<KEY>]
// Layout: <root>/tasks/<KEY>/{TASK.md,STATUS,REVIEW.md,REVIEW-CARD.md}; root is QUEUE_ROOT, else the main checkout of
// the cwd's git repo (also from inside a linked worktree such as .worktrees/<KEY>), else the cwd.
// Every transition appends {"at","key","from","to","by","reason"} to log/queue.jsonl.
// pick: priority high > normal > low, then the oldest (first queue log line, else TASK.md mtime). A task whose Edits may
// overlap a started task's Edits waits. Overlap is conservative (flow-check's mayOverlap, the rule the plan gate uses
// for one wave): two globs overlap when the literal part of one before its first wildcard starts the other's, so a
// literal path that a glob matches always counts; "src/a.js" and "src/*.ts" count too (a false overlap only waits).
// Counting and choosing run under one lock (mkdir log/queue/pick.lock, stale after 60 s), and each started task holds
// log/queue/claim-<KEY> until it leaves started, so concurrent picks never start one task twice or run more than N.
// A started task gets the worktree .worktrees/<KEY> on branch task/<KEY> (reused after rework, so the agent sees its
// earlier work and the note), then its runner: QUEUE_RUNNER, a /bin/sh template with {key} {worktree} {task} (quoted
// for the shell; {taskdir} is the task folder), else workers/phone/delegate.sh --no-gather task-<key>. The runner's
// environment has QUEUE_KEY, QUEUE_WORKTREE and QUEUE_TASK_DIR. pick waits for the runner; a runner that
// does the whole job should put itself in the background. A runner that fails blocks its task.
// accept, threat model: a person must type the KEY at a terminal (stdin is a TTY), and the task branch must still be
// at the commit the card was written for. This stops an agent or script that calls accept on its own (no TTY in a
// tool call) and an agent that commits after its card; a process of the same user determined to forge can drive a
// pseudo-terminal, and only another user account holding tasks/ and log/ stops that (as with tools/approve.mjs).
// One task folder: <root>/tasks/<KEY> in the main checkout, never a copy in the worktree. The agent writes its task-flow
// files there (STORY, SPEC, PLAN, EVIDENCE, VERIFY), verify-run writes the receipt there (log/), review-card writes the
// card there, and flow-check, verify-run and review-card are pointed at that folder; the worktree holds only the change.
// So the queue's own files never enter the worktree's tree hash, the card reads the same receipt the agent wrote, and
// the branch diff is only code. done refuses (rework) when the worktree has its own tasks/<KEY> with task-flow files,
// because then the agent wrote them where no gate reads them.
// Exit: 0 ok, 1 refused or a gate failed, 2 bad input.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mayOverlap } from './flow-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const STATES = ['draft', 'ready', 'started', 'review', 'accepted', 'rework', 'blocked'];
const PRIORITY = { high: 0, normal: 1, low: 2 };
const LOCK_STALE_MS = 60_000;

/** The main checkout of the cwd's repo, so a call from inside .worktrees/<KEY> still finds tasks/ and log/. */
function mainRoot(dir) {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, encoding: 'utf8' });
  const common = r.status === 0 ? r.stdout.trim() : '';
  return common && basename(common) === '.git' ? dirname(common) : dir;
}
const root = resolve(process.env.QUEUE_ROOT || mainRoot(process.cwd()));
const tasksDir = join(root, 'tasks');
const logFile = join(root, 'log', 'queue.jsonl');
const queueDir = join(root, 'log', 'queue');
const taskDir = (k) => join(tasksDir, k);
const rel = (k, f) => `tasks/${k}/${f}`;
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

class Exit extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = (msg) => { throw new Exit(2, msg); };
const refuse = (msg) => { throw new Exit(1, msg); };

/** Fields of TASK.md: title, goal, edits[], priority. */
export function parseTask(text) {
  const field = (k) => text.match(new RegExp(`^${k}:[ \\t]*(.*)$`, 'im'))?.[1]?.trim() ?? '';
  const p = field('Priority').toLowerCase();
  return {
    title: text.match(/^#[ \t]+(.+)$/m)?.[1]?.trim() ?? '',
    goal: field('Goal'),
    edits: field('Edits').split(',').map((s) => s.trim().replace(/^`|`$/g, '')).filter(Boolean),
    priority: p in PRIORITY ? p : 'normal',
  };
}

/** Do two Edits lists possibly touch one file? Conservative: see the header. */
export const listsOverlap = (a, b) => a.some((x) => b.some((y) => mayOverlap(x, y)));

const statusOf = (k) => { const s = read(join(taskDir(k), 'STATUS'))?.trim(); return STATES.includes(s) ? s : 'draft'; };
const taskOf = (k) => parseTask(read(join(taskDir(k), 'TASK.md')) ?? '');
const keys = () => (existsSync(tasksDir) ? readdirSync(tasksDir).filter((k) => KEY_RE.test(k) && existsSync(join(taskDir(k), 'TASK.md'))).sort() : []);
const logLines = () => (read(logFile) ?? '').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const by = (flags) => flags.by || process.env.QUEUE_BY || process.env.USER || 'unknown';

function git(args, cwd = root) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** Writes STATUS (atomically) and one log line; a task leaving started gives back its claim. */
function move(k, to, byWhom, reason = '', extra = {}) {
  const f = join(taskDir(k), 'STATUS');
  const from = existsSync(f) ? statusOf(k) : 'none';
  writeFileSync(`${f}.tmp`, `${to}\n`);
  renameSync(`${f}.tmp`, f);
  mkdirSync(dirname(logFile), { recursive: true });
  appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), key: k, from, to, by: byWhom, reason, ...extra }) + '\n');
  if (from === 'started' && to !== 'started') rmSync(join(queueDir, `claim-${k}`), { recursive: true, force: true });
  return from;
}

function appendReview(k, who, note) {
  const f = join(taskDir(k), 'REVIEW.md');
  const head = existsSync(f) ? '\n' : '';
  appendFileSync(f, `${head}## ${new Date().toISOString().slice(0, 10)} sent back by ${who}\n${note.trim()}\n`);
}

function needTask(k) {
  if (!k || !KEY_RE.test(k)) bad(`KEY must match ${KEY_RE.source} (e.g. T-12)`);
  if (!existsSync(join(taskDir(k), 'TASK.md'))) bad(`no task ${k} (tasks/${k}/TASK.md is missing)`);
}

// ---------------------------------------------------------------- commands

function add([k, title], flags) {
  if (!k || !KEY_RE.test(k)) bad(`KEY must match ${KEY_RE.source} (e.g. T-12)`);
  if (k.length > 24) bad('KEY is at most 24 characters (it names the agent session)');
  if (!title?.trim() || /\n/.test(title)) bad('a one-line title is required');
  if (!flags.goal?.trim()) bad('--goal "<text>" is required');
  const edits = String(flags.edits ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!edits.length) bad('--edits "<glob>,<glob>" is required: the files the task may change');
  const priority = flags.priority ?? 'normal';
  if (!(priority in PRIORITY)) bad('--priority is high, normal or low');
  if (existsSync(taskDir(k))) refuse(`task ${k} exists already`);
  mkdirSync(taskDir(k), { recursive: true });
  writeFileSync(join(taskDir(k), 'TASK.md'), `# ${title.trim()}\nGoal: ${flags.goal.trim().replace(/\s*\n\s*/g, ' ')}\nEdits: ${edits.join(', ')}\nPriority: ${priority}\n`);
  move(k, 'draft', by(flags), 'added');
  console.log(`${k}: draft (${rel(k, 'TASK.md')}); next: node tools/queue.mjs ready ${k}`);
}

function ready([k], flags) {
  needTask(k);
  const from = statusOf(k);
  if (!['draft', 'rework', 'blocked'].includes(from)) refuse(`${k} is ${from}; only draft, rework or blocked tasks go to ready`);
  const r = spawnSync(process.execPath, [join(HERE, 'flow-check.mjs'), rel(k, ''), 'ready'], { cwd: root, encoding: 'utf8' });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (r.status === 0) { move(k, 'ready', by(flags), 'flow-check ready: PASS'); console.log(`${out}\n${k}: ready`); return; }
  if (r.status === 2 && /unknown stage/.test(out)) refuse(`${k}: INCOMPLETE: tools/flow-check.mjs has no "ready" stage yet, so the task stays ${from}\n${out}`);
  refuse(`${out}\n${k}: stays ${from} (flow-check ready: ${r.status === 1 ? 'FAIL' : r.status === 3 ? 'INCOMPLETE' : `exit ${r.status}`})`);
}

function lock() {
  mkdirSync(queueDir, { recursive: true });
  const dir = join(queueDir, 'pick.lock');
  for (const t0 = Date.now(); ;) {
    try { mkdirSync(dir); return () => rmSync(dir, { recursive: true, force: true }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    try { if (Date.now() - statSync(dir).mtimeMs > LOCK_STALE_MS) { rmSync(dir, { recursive: true, force: true }); continue; } } catch { continue; }
    if (Date.now() - t0 > 30_000) refuse('another pick holds log/queue/pick.lock for over 30 s');
    sleep(20 + Math.floor(Math.random() * 30));
  }
}

function order(list) {
  const first = new Map();
  logLines().forEach((l, i) => { if (!first.has(l.key)) first.set(l.key, Date.parse(l.at) || i); });
  const age = (k) => first.get(k) ?? statSync(join(taskDir(k), 'TASK.md')).mtimeMs;
  return list.sort((a, b) => PRIORITY[taskOf(a).priority] - PRIORITY[taskOf(b).priority] || age(a) - age(b) || a.localeCompare(b));
}

function brief(k, wt) {
  const t = taskOf(k);
  const T = taskDir(k);
  return `Task ${k}: ${t.title}. Read ${join(T, 'TASK.md')} and, if it exists, ${join(T, 'REVIEW.md')} (notes from an earlier review: address each). `
    + `Work only in the git worktree ${wt} (branch task/${k}) and change only files matching its Edits: ${t.edits.join(', ')}. `
    + `The task folder is ${T} (not a copy in the worktree): write STORY.md, SPEC.md, PLAN.md and EVIDENCE.md there. `
    + `Follow the task-flow skill (story, spec, plan, implement, verify; each stage passes node tools/flow-check.mjs ${T} <stage>, run from the worktree, before the next). `
    + `Commit your work on the branch, then run node tools/verify-run.mjs ${T} --repo ${wt} -- <your test command> and change nothing after it, `
    + `then finish with: node tools/queue.mjs done ${k}. It writes the review card; if it sends the task back, fix what it names and run it again.`;
}

function startWorktree(k) {
  const wt = join(root, '.worktrees', k);
  if (existsSync(join(wt, '.git'))) return { wt };
  git(['worktree', 'prune']);
  const has = git(['rev-parse', '--verify', '--quiet', `refs/heads/task/${k}`]).ok;
  const r = git(has ? ['worktree', 'add', wt, `task/${k}`] : ['worktree', 'add', wt, '-b', `task/${k}`]);
  return r.ok ? { wt } : { err: r.err.split('\n').at(-1) || 'git worktree add failed' };
}

function pick(_, flags) {
  const slots = Number(flags.slots ?? (process.env.QUEUE_SLOTS || 2));
  if (!Number.isInteger(slots) || slots < 0) bad('--slots is a whole number ≥ 0');
  const release = flags.dry ? () => {} : lock();
  const startedNow = [];
  try {
    const all = keys();
    if (!flags.dry) for (const e of existsSync(queueDir) ? readdirSync(queueDir) : []) {
      const m = e.match(/^claim-(.+)$/);
      if (m && statusOf(m[1]) !== 'started') rmSync(join(queueDir, e), { recursive: true, force: true });
    }
    const running = all.filter((k) => statusOf(k) === 'started');
    const free = slots - running.length;
    if (free <= 0) { console.log(`no free slot: ${running.length}/${slots} started`); return; }
    const busy = running.map((k) => taskOf(k).edits);
    const waiting = [];
    for (const k of order(all.filter((x) => statusOf(x) === 'ready'))) {
      if (startedNow.length >= free) break;
      const edits = taskOf(k).edits;
      if (!edits.length || busy.some((b) => listsOverlap(edits, b))) { waiting.push(k); continue; }
      if (flags.dry) { startedNow.push({ k }); busy.push(edits); continue; }
      try { mkdirSync(join(queueDir, `claim-${k}`)); } catch { continue; }
      const w = startWorktree(k);
      if (w.err) { move(k, 'blocked', 'queue', `worktree: ${w.err}`); rmSync(join(queueDir, `claim-${k}`), { recursive: true, force: true }); continue; }
      move(k, 'started', 'queue', `slot ${running.length + startedNow.length + 1}/${slots}`);
      startedNow.push({ k, wt: w.wt });
      busy.push(edits);
    }
    for (const { k } of startedNow) console.log(`${flags.dry ? 'would start' : 'started'} ${k}: ${taskOf(k).title}`);
    for (const k of waiting) console.log(`waits ${k}: its Edits may overlap a started task's`);
    if (!startedNow.length) console.log(`nothing to start (${running.length}/${slots} started)`);
  } finally { release(); }
  for (const { k, wt } of flags.dry ? [] : startedNow) {
    const tpl = process.env.QUEUE_RUNNER;
    const cmd = tpl
      ? tpl.replace(/\{(key|worktree|taskdir|task)\}/g, (_, n) => q({ key: k, worktree: wt, taskdir: taskDir(k), task: join(taskDir(k), 'TASK.md') }[n]))
      : `${q(join(HERE, '..', 'workers', 'phone', 'delegate.sh'))} --no-gather ${q(`task-${k.toLowerCase()}`)} ${q(brief(k, wt))}`;
    const r = spawnSync('/bin/sh', ['-c', cmd], { cwd: root, stdio: 'inherit', env: { ...process.env, QUEUE_KEY: k, QUEUE_WORKTREE: wt, QUEUE_TASK_DIR: taskDir(k) } });
    if (r.status !== 0 && statusOf(k) === 'started') move(k, 'blocked', 'queue', `runner exited ${r.status ?? r.signal}`);
  }
}

function baseBranch() {
  const o = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (o.ok && o.out) return o.out.replace(/^origin\//, '');
  const h = git(['symbolic-ref', '--short', 'HEAD']);
  return h.ok && h.out ? h.out : 'main';
}

function done([k], flags) {
  needTask(k);
  const from = statusOf(k);
  if (from !== 'started') refuse(`${k} is ${from}; only a started task can be done`);
  const wt = resolve(root, flags.repo ?? join('.worktrees', k));
  const card = join(HERE, 'review-card.mjs');
  let ok = false, reason;
  const copy = join(wt, 'tasks', k);
  const stray = existsSync(copy) && realpathSync(copy) !== realpathSync(taskDir(k))
    ? ['STORY.md', 'SPEC.md', 'PLAN.md', 'EVIDENCE.md', 'VERIFY', join('log', 'verify-receipt.json')].filter((f) => existsSync(join(copy, f))) : [];
  if (stray.length) reason = `task-flow files in the worktree's tasks/${k} (${stray.join(', ')}): the task folder is ${rel(k, '')} in the main checkout; move them there and run done again`;
  else if (!existsSync(card)) reason = 'review-card missing';
  else {
    const r = spawnSync(process.execPath, [card, rel(k, ''), '--repo', wt, '--base', baseBranch()], { cwd: root, encoding: 'utf8' });
    ok = r.status === 0;
    const lines = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').filter(Boolean);
    reason = lines.slice(-5).join('\n') || `review-card exited ${r.status ?? r.signal}`;
    if (r.status === 2) ok = false;
  }
  const head = git(['rev-parse', 'HEAD'], wt).out || null;
  if (ok) {
    move(k, 'review', by(flags), 'review card written', { head });
    console.log(`${k}: review (${rel(k, 'REVIEW-CARD.md')})`);
    return;
  }
  appendReview(k, 'gate', reason);
  move(k, 'rework', by(flags), reason.split('\n')[0], { head });
  refuse(`${k}: rework (sent back by gate)\n${reason}`);
}

function review() {
  const all = keys();
  const inReview = all.filter((k) => statusOf(k) === 'review');
  console.log(`In review (${inReview.length}):`);
  if (inReview.length) {
    const rows = inReview.map((k) => {
      const card = read(join(taskDir(k), 'REVIEW-CARD.md')) ?? '';
      const stat = card.split('\n').find((l) => /\d+ files? changed/.test(l))?.replace(/\*\*/g, '').trim() ?? '(no diff stat in card)';
      return [k, taskOf(k).title, rel(k, 'REVIEW-CARD.md'), stat];
    });
    const w = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i].length), ['KEY', 'TITLE', 'CARD'][i].length));
    console.log(`${'KEY'.padEnd(w[0])}  ${'TITLE'.padEnd(w[1])}  ${'CARD'.padEnd(w[2])}  DIFF`);
    for (const r of rows) console.log(`${r[0].padEnd(w[0])}  ${r[1].padEnd(w[1])}  ${r[2].padEnd(w[2])}  ${r[3]}`);
  }
  const log = logLines();
  const back = all.filter((k) => ['rework', 'blocked'].includes(statusOf(k)));
  if (back.length) console.log(`Rework or blocked (${back.length}):`);
  for (const k of back) console.log(`- ${k} ${statusOf(k)}: ${log.filter((l) => l.key === k).at(-1)?.reason || '(no reason logged)'}`);
}

function accept([k], flags) {
  needTask(k);
  const from = statusOf(k);
  if (from !== 'review') refuse(`${k} is ${from}; only a task in review can be accepted`);
  const at = logLines().filter((l) => l.key === k && l.to === 'review').at(-1)?.head;
  const now = git(['rev-parse', '--verify', '--quiet', `refs/heads/task/${k}`]).out;
  if (at && now && at !== now) refuse(`task/${k} moved since its card was written (${at.slice(0, 8)} → ${now.slice(0, 8)}); run done again`);
  if (!process.stdin.isTTY) refuse(`accept needs a person at a terminal: run it yourself and type ${k} (refused: stdin is not a terminal)`);
  process.stdout.write(`Accept ${k} "${taskOf(k).title}" at ${(now || '?').slice(0, 8)}? Type ${k} to confirm: `);
  const buf = Buffer.alloc(256);
  let typed = '';
  try { typed = buf.subarray(0, readSync(0, buf, 0, 256, null)).toString().trim(); } catch {}
  if (typed !== k) refuse('not confirmed');
  move(k, 'accepted', by(flags), `accepted by a person at a terminal${now ? ` at ${now.slice(0, 12)}` : ''}`, { head: now || null });
  console.log(`${k}: accepted. Nothing was merged or pushed; to merge locally:\n  git merge --no-ff task/${k}\n  git worktree remove .worktrees/${k}\n  git branch -d task/${k}`);
}

function rework([k, note], flags) {
  needTask(k);
  if (!note?.trim()) bad('a note is required: what to change');
  const from = statusOf(k);
  if (!['review', 'rework', 'blocked'].includes(from)) refuse(`${k} is ${from}; only review, rework or blocked tasks are sent back`);
  appendReview(k, by(flags), note);
  move(k, 'ready', by(flags), `sent back: ${note.trim().split('\n')[0]}`);
  console.log(`${k}: ready again (note in ${rel(k, 'REVIEW.md')}); the next pick resumes branch task/${k}`);
}

function block([k, reason], flags) {
  needTask(k);
  if (!reason?.trim()) bad('a reason is required');
  const from = statusOf(k);
  if (from === 'accepted') refuse(`${k} is accepted`);
  move(k, 'blocked', by(flags), reason.trim());
  console.log(`${k}: blocked (was ${from})`);
}

function status([k]) {
  if (k) {
    needTask(k);
    const t = taskOf(k);
    console.log(`${k}: ${statusOf(k)} · ${t.priority} · ${t.title}\nEdits: ${t.edits.join(', ')}\nBranch: task/${k}${existsSync(join(root, '.worktrees', k)) ? ` · worktree .worktrees/${k}` : ''}`);
    for (const l of logLines().filter((x) => x.key === k).slice(-5)) console.log(`  ${l.at} ${l.from} → ${l.to} by ${l.by}${l.reason ? `: ${l.reason}` : ''}`);
    return;
  }
  const all = keys();
  for (const x of all) console.log(`${x.padEnd(10)} ${statusOf(x).padEnd(8)} ${taskOf(x).priority.padEnd(6)} ${taskOf(x).title}`);
  const n = Object.fromEntries(STATES.map((s) => [s, all.filter((x) => statusOf(x) === s).length]));
  console.log(STATES.filter((s) => n[s]).map((s) => `${n[s]} ${s}`).join(' · ') || 'no tasks');
}

const COMMANDS = { add, ready, pick, done, review, accept, rework, block, status };
const VALUE_FLAGS = new Set(['goal', 'edits', 'priority', 'slots', 'repo', 'by']);

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const pos = [], flags = {};
  try {
    for (let i = 0; i < rest.length; i++) {
      const m = rest[i].match(/^--([a-z]+)$/);
      if (!m) { pos.push(rest[i]); continue; }
      if (VALUE_FLAGS.has(m[1])) { if (rest[i + 1] === undefined) bad(`--${m[1]} needs a value`); flags[m[1]] = rest[++i]; }
      else if (m[1] === 'dry') flags.dry = true;
      else bad(`unknown option --${m[1]}`);
    }
    if (!COMMANDS[cmd]) bad(`usage: node tools/queue.mjs ${Object.keys(COMMANDS).join('|')} ... (see the header)`);
    COMMANDS[cmd](pos, flags);
  } catch (e) {
    if (!(e instanceof Exit)) throw e;
    console.log(e.message);
    process.exitCode = e.code;
  }
}
