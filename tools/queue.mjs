#!/usr/bin/env node
// The queue-and-review loop: the owner writes short tasks, agents take them as slots free up, each finished task
// waits as one review card, and only a person accepts it. STATUS files and the log are written here and nowhere else
// (hooks/protect-guard.mjs keeps agents' file tools and shell writes off them), so a task's state is what this tool
// decided, not what an agent wrote.
//   node tools/queue.mjs add <KEY> "<title>" --goal "<text>" --edits "<glob>,<glob>" [--priority high|normal|low]
//                        [--verify "<command>"]
//   node tools/queue.mjs ready <KEY>          gate: tools/flow-check.mjs <task> ready; PASS → ready (TASK.md frozen)
//   node tools/queue.mjs pick [--slots N] [--dry]    start ready tasks while fewer than N (--slots, QUEUE_SLOTS, 2) run
//   node tools/queue.mjs done <KEY>           runs verify and the review card itself; exit 0 → review, else rework
//   node tools/queue.mjs review               tasks waiting for the human (card, diff stat), and rework/blocked ones
//   node tools/queue.mjs accept <KEY> [--by <name>]       a person only; never merges or pushes, prints the commands
//   node tools/queue.mjs rework <KEY> "<note>" [--by <name>]   a person only; note to REVIEW.md, back to ready
//   node tools/queue.mjs block <KEY> "<reason>"   a person only   |   status [<KEY>]
// Layout: <root>/tasks/<KEY>/{TASK.md,STATUS,REVIEW.md,REVIEW-CARD.md}; root is QUEUE_ROOT, else the main checkout of
// the cwd's git repo (also from inside a linked worktree such as .worktrees/<KEY>), else the cwd. The main checkout is
// found from `git rev-parse --git-common-dir`: its parent when it is named .git, else the common dir's core.worktree
// (a submodule), else --show-toplevel when the cwd is that checkout itself (--separate-git-dir); a linked worktree of a
// repo where none of these holds (a bare repo, a separate git dir) is refused "cannot find the main checkout".
// Every transition appends {"at","key","from","to","by","reason"} to log/queue.jsonl (ready adds the snapshot's sha256,
// pick the base commit, review the head the card was written for). by is --by (only when stdin is a terminal), else
// QUEUE_BY, else USER.
// Trusted gate: ready, done, accept, rework and block refuse to run from a copy of this file inside <root>/.worktrees/
// ("run the main checkout's queue.mjs"), and every tool they call is <root>/tools/<tool>, so an agent cannot gate its
// own work with tools it edited in its worktree.
// Frozen task: ready copies TASK.md to log/queue/tasks/<KEY>.md (protected, like all of log/queue/**). pick, done, the
// brief, the card and status read Title/Edits/Priority/Verify from that snapshot, never from the live TASK.md, which a
// person or an agent may still edit. TASK.md is read by tools/task-file.mjs (the parser the ready gate uses).
// People only: accept, rework, block, and ready when the task is blocked or in rework, need stdin to be a terminal and
// the KEY typed at the prompt. Threat model: this stops an agent or script that calls them on its own (no TTY in a tool
// call); a process of the same user determined to forge can drive a pseudo-terminal, and only another user account
// holding tasks/ and log/ stops that (as with tools/approve.mjs).
// pick: priority high > normal > low, then the oldest (first queue log line, else TASK.md mtime). A task whose Edits may
// overlap a started task's Edits waits. Overlap is conservative (flow-check's mayOverlap, the rule the plan gate uses
// for one wave, on globs without ./ segments): two globs overlap when the literal part of one before its first wildcard
// starts the other's, so a literal path that a glob matches always counts; "src/a.js" and "src/*.ts" count too (a false
// overlap only waits). Counting and choosing run under one lock (mkdir log/queue/pick.lock; its mtime is refreshed
// before each worktree is added; stale after 60 s or QUEUE_LOCK_STALE_MS, then stolen by renaming it to a unique name
// and removing that, so two waiting picks never both take it), and each started task holds log/queue/claim-<KEY> until
// it leaves started, so concurrent picks never start one task twice or run more than N.
// A started task gets the worktree .worktrees/<KEY> on branch task/<KEY>, created from the main checkout's HEAD (the base
// commit, logged; a branch reused after rework keeps its first base, so the agent sees its earlier work and the note).
// pick refuses to launch an agent in a worktree without .claude/settings.json or hooks/protect-guard.mjs (blocked, the
// reason names the missing file), because there the agent would run with no guard. Then its runner: QUEUE_RUNNER, a
// /bin/sh template with {key} {worktree} {task} (quoted for the shell; {task} is the snapshot, {taskdir} the task
// folder), else <root>/workers/phone/delegate.sh --no-gather task-<key> with a brief that names <root>/tools/queue.mjs by
// its absolute path. The runner's environment has QUEUE_KEY, QUEUE_WORKTREE and QUEUE_TASK_DIR. pick waits for the
// runner; a runner that does the whole job should put itself in the background. A runner that fails blocks its task.
// done, in this order: HEAD of the worktree read (it must be task/<KEY>); <root>/tools/verify-run.mjs <task> --repo <wt>
// -- <cmd>, where cmd is the snapshot's Verify (/bin/sh -c "<Verify>"), else the base commit's ./verify (git cat-file
// into a temporary file, run with the worktree as cwd), else rework "no Verify in TASK.md and no ./verify"; then
// verify-run check <task> --repo <wt> --expect-args -- <cmd> (the receipt must be done's own run); then
// <root>/tools/review-card.mjs <task> --repo <wt> --base <base> --task <snapshot> --verify-args -- <cmd>; then HEAD read
// again: changed → rework "branch moved while it was checked". The review log line records the head read before.
// A receipt the agent made itself is never trusted; running verify-run is optional for the agent.
// block on a started task does not stop the agent's session: the claim stays, and ready or rework refuse while
// log/queue/claim-<KEY> exists unless the person types "<KEY> stopped".
// accept: the task branch must still be at the commit the card was written for; if it moved, send it back with rework.
// One task folder: <root>/tasks/<KEY> in the main checkout, never a copy in the worktree. The agent writes its task-flow
// files there (STORY, SPEC, PLAN, EVIDENCE, VERIFY), verify-run writes the receipt there (log/), review-card writes the
// card there; the worktree holds only the change. done refuses (rework) when the worktree has its own tasks/<KEY> with
// task-flow files, because then the agent wrote them where no gate reads them.
// Exit: 0 ok, 1 refused or a gate failed, 2 bad input.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mayOverlap } from './flow-check.mjs';
import { parseTask } from './task-file.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const STATES = ['draft', 'ready', 'started', 'review', 'accepted', 'rework', 'blocked'];
const PRIORITY = { high: 0, normal: 1, low: 2 };
const LOCK_STALE_MS = Number(process.env.QUEUE_LOCK_STALE_MS) > 0 ? Number(process.env.QUEUE_LOCK_STALE_MS) : 60_000;
const GUARD_FILES = ['.claude/settings.json', 'hooks/protect-guard.mjs'];

class Exit extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = (msg) => { throw new Exit(2, msg); };
const refuse = (msg) => { throw new Exit(1, msg); };

/** The main checkout of the repo `dir` is in (see the header); `dir` itself when it is not in a git repo. */
export function mainRoot(dir) {
  const rp = (...a) => spawnSync('git', ['rev-parse', ...a], { cwd: dir, encoding: 'utf8' });
  const r = rp('--path-format=absolute', '--git-common-dir', '--absolute-git-dir');
  if (r.status !== 0) return dir;
  const [common, gitdir] = r.stdout.trim().split('\n');
  if (basename(common) === '.git') return dirname(common);
  const wt = spawnSync('git', ['config', '--file', join(common, 'config'), '--get', 'core.worktree'], { encoding: 'utf8' });
  if (wt.status === 0 && wt.stdout.trim()) return resolve(common, wt.stdout.trim());
  const top = rp('--show-toplevel');
  if (gitdir === common && top.status === 0 && top.stdout.trim()) return top.stdout.trim();
  refuse(`cannot find the main checkout: the git dir ${common} is not named .git and has no core.worktree; run from the main checkout or set QUEUE_ROOT`);
}

let root, tasksDir, logFile, queueDir, TOOLS;
const taskDir = (k) => join(tasksDir, k);
const snapFile = (k) => join(queueDir, 'tasks', `${k}.md`);
const rel = (k, f) => `tasks/${k}/${f}`;
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const within = (base, p) => { const r = relative(base, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };

/** An Edits glob normalised for the overlap test: no ./ segments, no doubled or trailing slash. */
export const normGlob = (g) => g.replace(/\\/g, '/').replace(/\/+/g, '/').split('/').filter((s, i, a) => s !== '.' || a.length === 1).join('/').replace(/(.)\/$/, '$1');

/** Do two Edits lists possibly touch one file? Conservative: see the header. */
export const listsOverlap = (a, b) => a.map(normGlob).some((x) => b.map(normGlob).some((y) => mayOverlap(x, y)));

const statusOf = (k) => { const s = read(join(taskDir(k), 'STATUS'))?.trim(); return STATES.includes(s) ? s : 'draft'; };
/** The task as frozen at ready (the snapshot); before the first ready, the live TASK.md. */
const taskOf = (k) => parseTask(read(snapFile(k)) ?? read(join(taskDir(k), 'TASK.md')) ?? '');
const titleOf = (k) => taskOf(k).title ?? '';
const keys = () => (existsSync(tasksDir) ? readdirSync(tasksDir).filter((k) => KEY_RE.test(k) && existsSync(join(taskDir(k), 'TASK.md'))).sort() : []);
const logLines = () => (read(logFile) ?? '').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const by = (flags) => (flags.by && process.stdin.isTTY ? flags.by : process.env.QUEUE_BY || process.env.USER || 'unknown');
const claimOf = (k) => join(queueDir, `claim-${k}`);
const queueCmd = () => `node ${join(root, 'tools', 'queue.mjs')}`;

function git(args, cwd = root) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
function node(args, cwd = root) {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });
  return { code: r.status ?? r.signal, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/** Writes STATUS (atomically) and one log line; a task leaving started gives back its claim (unless keepClaim). */
function move(k, to, byWhom, reason = '', extra = {}, { keepClaim = false } = {}) {
  const f = join(taskDir(k), 'STATUS');
  const from = existsSync(f) ? statusOf(k) : 'none';
  writeFileSync(`${f}.tmp`, `${to}\n`);
  renameSync(`${f}.tmp`, f);
  mkdirSync(dirname(logFile), { recursive: true });
  appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), key: k, from, to, by: byWhom, reason, ...extra }) + '\n');
  if (from === 'started' && to !== 'started' && !keepClaim) rmSync(claimOf(k), { recursive: true, force: true });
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

/** The gate verbs run only from the main checkout's copy of this file, never from one inside .worktrees/. */
function trusted(verb) {
  let here = HERE, wts = join(root, '.worktrees');
  try { here = realpathSync(HERE); } catch {}
  try { wts = join(realpathSync(root), '.worktrees'); } catch {}
  if (within(wts, here)) refuse(`${verb} refused: this queue.mjs is a copy inside .worktrees/; run the main checkout's queue.mjs: ${queueCmd()} ${verb} ...`);
}

/** A person at a terminal types `expected` (default the KEY). */
function person(verb, k, question, expected = k) {
  if (!process.stdin.isTTY) refuse(`${verb} needs a person at a terminal: run it yourself and type ${k} (refused: stdin is not a terminal)`);
  process.stdout.write(`${question} Type ${expected} to confirm: `);
  const buf = Buffer.alloc(256);
  let typed = '';
  try { typed = buf.subarray(0, readSync(0, buf, 0, 256, null)).toString().trim(); } catch {}
  if (typed !== expected) refuse('not confirmed');
}

/** Back to ready from blocked or rework: a person, and a claim that still exists (a session that may run) confirmed. */
function personToReady(verb, k, question) {
  if (existsSync(claimOf(k))) person(verb, k, `${question}\nlog/queue/claim-${k} still exists: the agent session started for ${k} may still be running in .worktrees/${k}. Stop it first.`, `${k} stopped`);
  else person(verb, k, question);
  rmSync(claimOf(k), { recursive: true, force: true });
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
  if (flags.verify !== undefined && (!flags.verify.trim() || /\n/.test(flags.verify))) bad('--verify is one command line');
  if (existsSync(taskDir(k))) refuse(`task ${k} exists already`);
  mkdirSync(taskDir(k), { recursive: true });
  writeFileSync(join(taskDir(k), 'TASK.md'), `# ${title.trim()}\nGoal: ${flags.goal.trim().replace(/\s*\n\s*/g, ' ')}\nEdits: ${edits.join(', ')}\nPriority: ${priority}\n${flags.verify ? `Verify: ${flags.verify.trim()}\n` : ''}`);
  move(k, 'draft', by(flags), 'added');
  console.log(`${k}: draft (${rel(k, 'TASK.md')}); next: node tools/queue.mjs ready ${k}`);
}

function ready([k], flags) {
  trusted('ready');
  needTask(k);
  const from = statusOf(k);
  if (!['draft', 'rework', 'blocked'].includes(from)) refuse(`${k} is ${from}; only draft, rework or blocked tasks go to ready`);
  const r = node([join(TOOLS, 'flow-check.mjs'), taskDir(k), 'ready']);
  if (r.code !== 0) refuse(`${r.out}\n${k}: stays ${from} (flow-check ready: ${r.code === 1 ? 'FAIL' : r.code === 3 ? 'INCOMPLETE' : `exit ${r.code}`})`);
  if (from !== 'draft') personToReady('ready', k, `${k} is ${from}; move it to ready again?`);
  const text = readFileSync(join(taskDir(k), 'TASK.md'));
  mkdirSync(dirname(snapFile(k)), { recursive: true });
  writeFileSync(`${snapFile(k)}.tmp`, text);
  renameSync(`${snapFile(k)}.tmp`, snapFile(k));
  move(k, 'ready', by(flags), 'flow-check ready: PASS', { snapshot: `log/queue/tasks/${k}.md`, sha256: sha256(text) });
  console.log(`${r.out}\n${k}: ready (TASK.md frozen in log/queue/tasks/${k}.md; later edits to TASK.md are not used)`);
}

function lock() {
  mkdirSync(queueDir, { recursive: true });
  const dir = join(queueDir, 'pick.lock');
  for (const t0 = Date.now(); ;) {
    try {
      mkdirSync(dir);
      return { refresh: () => { try { const now = new Date(); utimesSync(dir, now, now); } catch {} }, release: () => rmSync(dir, { recursive: true, force: true }) };
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
    try {
      if (Date.now() - statSync(dir).mtimeMs > LOCK_STALE_MS) {
        // Steal by rename: only one waiting pick can move this folder away; the others find it gone and try again.
        const gone = `${dir}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        renameSync(dir, gone);
        rmSync(gone, { recursive: true, force: true });
        continue;
      }
    } catch { continue; }
    if (Date.now() - t0 > 30_000) refuse('another pick holds log/queue/pick.lock for over 30 s');
    sleep(20 + Math.floor(Math.random() * 30));
  }
}

function order(list) {
  const first = new Map();
  logLines().forEach((l, i) => { if (!first.has(l.key)) first.set(l.key, Date.parse(l.at) || i); });
  const age = (k) => first.get(k) ?? statSync(join(taskDir(k), 'TASK.md')).mtimeMs;
  const pr = (k) => PRIORITY[taskOf(k).priority] ?? PRIORITY.normal;
  return list.sort((a, b) => pr(a) - pr(b) || age(a) - age(b) || a.localeCompare(b));
}

/** The base commit recorded at pick for this task (the last started line that has one). */
const baseOf = (k) => logLines().filter((l) => l.key === k && l.to === 'started' && l.base).at(-1)?.base ?? null;

/** The agent's brief for the default runner. */
export function brief(k, wt) {
  const t = taskOf(k);
  const T = taskDir(k);
  const tool = (n) => join(root, 'tools', n);
  const verify = t.verify ? `done runs the task's Verify command (${t.verify}) itself` : "done runs the base commit's ./verify itself";
  return `Task ${k}: ${t.title}. Read ${snapFile(k)} (the task as it was made ready; TASK.md edits after that are not used) and, if it exists, ${join(T, 'REVIEW.md')} (notes from an earlier review: address each). `
    + `Work only in the git worktree ${wt} (branch task/${k}) and change only files matching its Edits: ${t.edits.join(', ')}. `
    + `The task folder is ${T} (not a copy in the worktree): write STORY.md, SPEC.md, PLAN.md and EVIDENCE.md there. `
    + `Follow the task-flow skill (story, spec, plan, implement, verify; each stage passes node ${tool('flow-check.mjs')} ${T} <stage>, run from the worktree, before the next). `
    + `Commit your work on the branch and leave the worktree clean. Running node ${tool('verify-run.mjs')} ${T} --repo ${wt} -- <test command> is optional, for yourself: ${verify} and trusts no receipt you made. `
    + `Finish with: node ${tool('queue.mjs')} done ${k} (this exact path, the main checkout's copy; a copy in the worktree is refused). It writes the review card. `
    + `If it sends the task back (rework), stop: the reason is in ${join(T, 'REVIEW.md')}, and the next step is a person's queue ready ${k} or queue rework ${k} "<note>", not done again.`;
}

function startWorktree(k, base) {
  const wt = join(root, '.worktrees', k);
  if (existsSync(join(wt, '.git'))) return { wt };
  git(['worktree', 'prune']);
  const has = git(['rev-parse', '--verify', '--quiet', `refs/heads/task/${k}`]).ok;
  const r = git(has ? ['worktree', 'add', wt, `task/${k}`] : ['worktree', 'add', wt, '-b', `task/${k}`, base]);
  return r.ok ? { wt } : { err: r.err.split('\n').at(-1) || 'git worktree add failed' };
}

/** Base commit for a start: the first base of a reused branch, else the main checkout's HEAD now. */
function baseFor(k) {
  if (git(['rev-parse', '--verify', '--quiet', `refs/heads/task/${k}`]).ok) return baseOf(k) || git(['merge-base', 'HEAD', `task/${k}`]).out || null;
  return git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).out || null;
}

function pick(_, flags) {
  const slots = Number(flags.slots ?? (process.env.QUEUE_SLOTS || 2));
  if (!Number.isInteger(slots) || slots < 0) bad('--slots is a whole number ≥ 0');
  const held = flags.dry ? { refresh() {}, release() {} } : lock();
  const startedNow = [];
  try {
    const all = keys();
    // A blocked task keeps its claim: its session was not stopped (see block).
    if (!flags.dry) for (const e of existsSync(queueDir) ? readdirSync(queueDir) : []) {
      const m = e.match(/^claim-(.+)$/);
      if (m && !['started', 'blocked'].includes(statusOf(m[1]))) rmSync(join(queueDir, e), { recursive: true, force: true });
    }
    const running = all.filter((k) => statusOf(k) === 'started');
    const free = slots - running.length;
    if (free <= 0) { console.log(`no free slot: ${running.length}/${slots} started`); return; }
    const busy = running.map((k) => taskOf(k).edits);
    const waiting = [];
    for (const k of order(all.filter((x) => statusOf(x) === 'ready'))) {
      if (startedNow.length >= free) break;
      if (!existsSync(snapFile(k))) {
        if (!flags.dry) move(k, 'blocked', 'queue', `no TASK.md snapshot (log/queue/tasks/${k}.md): a person runs ready ${k} again`);
        continue;
      }
      const edits = taskOf(k).edits;
      if (!edits.length || busy.some((b) => listsOverlap(edits, b))) { waiting.push(k); continue; }
      if (flags.dry) { startedNow.push({ k }); busy.push(edits); continue; }
      try { mkdirSync(claimOf(k)); } catch { continue; }
      const giveBack = () => rmSync(claimOf(k), { recursive: true, force: true });
      const base = baseFor(k);
      if (!base) { move(k, 'blocked', 'queue', 'worktree: the main checkout has no commit to start from'); giveBack(); continue; }
      held.refresh();
      const w = startWorktree(k, base);
      if (w.err) { move(k, 'blocked', 'queue', `worktree: ${w.err}`); giveBack(); continue; }
      const missing = GUARD_FILES.filter((f) => !existsSync(join(w.wt, f)));
      if (missing.length) {
        move(k, 'blocked', 'queue', `worktree .worktrees/${k} lacks ${missing.join(' and ')}: an agent there would run without protect-guard; commit them to the base branch`);
        giveBack();
        continue;
      }
      move(k, 'started', 'queue', `slot ${running.length + startedNow.length + 1}/${slots}`, { base });
      startedNow.push({ k, wt: w.wt });
      busy.push(edits);
    }
    for (const { k } of startedNow) console.log(`${flags.dry ? 'would start' : 'started'} ${k}: ${titleOf(k)}`);
    for (const k of waiting) console.log(`waits ${k}: its Edits may overlap a started task's`);
    if (!startedNow.length) console.log(`nothing to start (${running.length}/${slots} started)`);
  } finally { held.release(); }
  for (const { k, wt } of flags.dry ? [] : startedNow) {
    const tpl = process.env.QUEUE_RUNNER;
    const cmd = tpl
      ? tpl.replace(/\{(key|worktree|taskdir|task)\}/g, (_, n) => q({ key: k, worktree: wt, taskdir: taskDir(k), task: snapFile(k) }[n]))
      : `${q(join(root, 'workers', 'phone', 'delegate.sh'))} --no-gather ${q(`task-${k.toLowerCase()}`)} ${q(brief(k, wt))}`;
    const r = spawnSync('/bin/sh', ['-c', cmd], { cwd: root, stdio: 'inherit', env: { ...process.env, QUEUE_KEY: k, QUEUE_WORKTREE: wt, QUEUE_TASK_DIR: taskDir(k) } });
    if (r.status !== 0 && statusOf(k) === 'started') move(k, 'blocked', 'queue', `runner exited ${r.status ?? r.signal}`);
  }
}

const tail = (out, n = 5) => out.split('\n').filter(Boolean).slice(-n).join('\n');

/** The verify command done runs: the snapshot's Verify, else a temporary copy of the base commit's ./verify. */
function verifyCommand(t, base, wt) {
  if (t.verify) return { cmd: ['/bin/sh', '-c', t.verify] };
  const type = git(['cat-file', '-t', `${base}:verify`], wt);
  if (!type.ok || type.out !== 'blob') return { err: 'no Verify in TASK.md and no ./verify' };
  const r = spawnSync('git', ['cat-file', 'blob', `${base}:verify`], { cwd: wt, maxBuffer: 64 << 20 });
  if (r.status !== 0) return { err: `cannot read ./verify of the base commit ${base.slice(0, 12)}` };
  const tmp = mkdtempSync(join(tmpdir(), 'queue-verify-'));
  const f = join(tmp, 'verify');
  writeFileSync(f, r.stdout);
  chmodSync(f, 0o700);
  return { cmd: [f], cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

/** done's checks in order; {ok, head} or {reason, head}. head is HEAD as read before verify ran. */
function check(k, wt) {
  const T = taskDir(k);
  const copy = join(wt, 'tasks', k);
  const stray = existsSync(copy) && realpathSync(copy) !== realpathSync(T)
    ? ['STORY.md', 'SPEC.md', 'PLAN.md', 'EVIDENCE.md', 'VERIFY', join('log', 'verify-receipt.json')].filter((f) => existsSync(join(copy, f))) : [];
  if (stray.length) return { reason: `task-flow files in the worktree's tasks/${k} (${stray.join(', ')}): the task folder is ${rel(k, '')} in the main checkout; move them there` };
  if (!existsSync(snapFile(k))) return { reason: `no TASK.md snapshot (log/queue/tasks/${k}.md)` };
  const base = baseOf(k);
  if (!base) return { reason: 'no base commit recorded at pick' };
  const head = git(['rev-parse', '--verify', '--quiet', 'HEAD'], wt).out;
  if (!head) return { reason: `no commit in .worktrees/${k}` };
  const branch = git(['rev-parse', '--verify', '--quiet', `refs/heads/task/${k}`]).out;
  if (head !== branch) return { reason: `the worktree is not at branch task/${k} (HEAD ${head.slice(0, 8)}, task/${k} ${(branch || '?').slice(0, 8)})` };
  for (const t of ['verify-run.mjs', 'review-card.mjs']) if (!existsSync(join(TOOLS, t))) return { reason: `${t} missing in the main checkout's tools/`, head };
  const v = verifyCommand(parseTask(readFileSync(snapFile(k), 'utf8')), base, wt);
  if (v.err) return { reason: v.err, head };
  try {
    const run = node([join(TOOLS, 'verify-run.mjs'), T, '--repo', wt, '--', ...v.cmd], wt);
    const held = node([join(TOOLS, 'verify-run.mjs'), 'check', T, '--repo', wt, '--expect-args', '--', ...v.cmd]);
    if (held.code !== 0) return { reason: `verify: ${held.out.split('\n')[0] || `check exited ${held.code}`}${run.out ? `\n${tail(run.out, 3)}` : ''}`, head };
    const card = node([join(TOOLS, 'review-card.mjs'), T, '--repo', wt, '--base', base, '--task', snapFile(k), '--verify-args', '--', ...v.cmd]);
    if (card.code !== 0) return { reason: tail(card.out) || `review-card exited ${card.code}`, head };
    return { ok: true, head };
  } finally { v.cleanup?.(); }
}

function done([k], flags) {
  trusted('done');
  needTask(k);
  const from = statusOf(k);
  if (from !== 'started') refuse(`${k} is ${from}; only a started task can be done${['rework', 'blocked'].includes(from) ? ` (next: a person runs queue ready ${k} or queue rework ${k} "<note>")` : ''}`);
  const own = join(root, '.worktrees', k);
  const wt = resolve(root, flags.repo ?? own);
  if (!existsSync(wt) || !existsSync(own) || realpathSync(wt) !== realpathSync(own)) bad(`done checks the task's own worktree .worktrees/${k} only`);
  const r = check(k, wt);
  // The branch must not move while it is checked: the head recorded is the one read before verify ran.
  const after = git(['rev-parse', '--verify', '--quiet', 'HEAD'], wt).out;
  if (r.head && after !== r.head) Object.assign(r, { ok: false, reason: `branch moved while it was checked (${r.head.slice(0, 8)} → ${(after || '?').slice(0, 8)})` });
  const head = r.head ?? null;
  if (r.ok) {
    move(k, 'review', by(flags), 'review card written', { head });
    console.log(`${k}: review (${rel(k, 'REVIEW-CARD.md')})`);
    return;
  }
  appendReview(k, 'gate', r.reason);
  move(k, 'rework', by(flags), r.reason.split('\n')[0], { head });
  refuse(`${k}: rework (sent back by gate)\n${r.reason}\nNext: a person reads ${rel(k, 'REVIEW.md')} and runs ${queueCmd()} ready ${k} (or rework ${k} "<note>"); done again is refused, the task is no longer started.`);
}

function review() {
  const all = keys();
  const inReview = all.filter((k) => statusOf(k) === 'review');
  console.log(`In review (${inReview.length}):`);
  if (inReview.length) {
    const rows = inReview.map((k) => {
      const card = read(join(taskDir(k), 'REVIEW-CARD.md')) ?? '';
      const stat = card.split('\n').find((l) => /\d+ files? changed/.test(l))?.replace(/\*\*/g, '').trim() ?? '(no diff stat in card)';
      return [k, titleOf(k), rel(k, 'REVIEW-CARD.md'), stat];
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
  trusted('accept');
  needTask(k);
  const from = statusOf(k);
  if (from !== 'review') refuse(`${k} is ${from}; only a task in review can be accepted`);
  const at = logLines().filter((l) => l.key === k && l.to === 'review').at(-1)?.head;
  const now = git(['rev-parse', '--verify', '--quiet', `refs/heads/task/${k}`]).out;
  if (at && now && at !== now) refuse(`task/${k} moved since its card was written (${at.slice(0, 8)} → ${now.slice(0, 8)}); send it back so a new card is written: ${queueCmd()} rework ${k} "<note>"`);
  person('accept', k, `Accept ${k} "${titleOf(k)}" at ${(now || '?').slice(0, 8)}?`);
  move(k, 'accepted', by(flags), `accepted by a person at a terminal${now ? ` at ${now.slice(0, 12)}` : ''}`, { head: now || null });
  console.log(`${k}: accepted. Nothing was merged or pushed; to merge locally:\n  git merge --no-ff task/${k}\n  git worktree remove .worktrees/${k}\n  git branch -d task/${k}`);
}

function rework([k, note], flags) {
  trusted('rework');
  needTask(k);
  if (!note?.trim()) bad('a note is required: what to change');
  const from = statusOf(k);
  if (!['review', 'rework', 'blocked'].includes(from)) refuse(`${k} is ${from}; only review, rework or blocked tasks are sent back`);
  personToReady('rework', k, `Send ${k} back to ready with your note?`);
  appendReview(k, by(flags), note);
  move(k, 'ready', by(flags), `sent back: ${note.trim().split('\n')[0]}`);
  console.log(`${k}: ready again (note in ${rel(k, 'REVIEW.md')}); the next pick resumes branch task/${k}`);
}

function block([k, reason], flags) {
  trusted('block');
  needTask(k);
  if (!reason?.trim()) bad('a reason is required');
  const from = statusOf(k);
  if (from === 'accepted') refuse(`${k} is accepted`);
  person('block', k, `Block ${k} (${from})?${from === 'started' ? ' Its running agent is not stopped by this.' : ''}`);
  move(k, 'blocked', by(flags), reason.trim(), {}, { keepClaim: from === 'started' });
  console.log(`${k}: blocked (was ${from})${from === 'started' ? `\nThe agent running in .worktrees/${k} is not stopped: stop its session yourself. ready and rework refuse while log/queue/claim-${k} exists unless you type "${k} stopped".` : ''}`);
}

function status([k]) {
  if (k) {
    needTask(k);
    const t = taskOf(k);
    console.log(`${k}: ${statusOf(k)} · ${t.priority} · ${t.title ?? ''}\nEdits: ${t.edits.join(', ')}${t.verify ? `\nVerify: ${t.verify}` : ''}\nBranch: task/${k}${existsSync(join(root, '.worktrees', k)) ? ` · worktree .worktrees/${k}` : ''}`);
    for (const l of logLines().filter((x) => x.key === k).slice(-5)) console.log(`  ${l.at} ${l.from} → ${l.to} by ${l.by}${l.reason ? `: ${l.reason}` : ''}`);
    return;
  }
  const all = keys();
  for (const x of all) console.log(`${x.padEnd(10)} ${statusOf(x).padEnd(8)} ${taskOf(x).priority.padEnd(6)} ${titleOf(x)}`);
  const n = Object.fromEntries(STATES.map((s) => [s, all.filter((x) => statusOf(x) === s).length]));
  console.log(STATES.filter((s) => n[s]).map((s) => `${n[s]} ${s}`).join(' · ') || 'no tasks');
}

const COMMANDS = { add, ready, pick, done, review, accept, rework, block, status };
const VALUE_FLAGS = new Set(['goal', 'edits', 'priority', 'slots', 'repo', 'by', 'verify']);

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
    root = resolve(process.env.QUEUE_ROOT || mainRoot(process.cwd()));
    tasksDir = join(root, 'tasks');
    logFile = join(root, 'log', 'queue.jsonl');
    queueDir = join(root, 'log', 'queue');
    TOOLS = join(root, 'tools');
    COMMANDS[cmd](pos, flags);
  } catch (e) {
    if (!(e instanceof Exit)) throw e;
    console.log(e.message);
    process.exitCode = e.code;
  }
}
