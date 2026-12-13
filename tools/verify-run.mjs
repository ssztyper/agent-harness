#!/usr/bin/env node
// Verify receipt bound to the exact tree: a green verdict can never belong to an older diff.
//   node tools/verify-run.mjs <task-dir> [--repo <dir>] [--timeout <s>] [-- <command> [args...]]
//   node tools/verify-run.mjs check <task-dir> [--repo <dir>]
// Commands: the one after `--`; else each non-empty, non-# line of <task-dir>/VERIFY (one shell command per line);
// else `./verify` in the repo when it is executable. Each runs in --repo (default: the cwd) with a timeout (default
// 900 s); stdout and stderr go only to <task-dir>/log/verify-<n>.log, never to the terminal, so a secret a test
// prints stays out of chat. Each log ends with "verify-run: exit <n> after <ms> ms", so a silent passing command still
// leaves a non-empty log that EVIDENCE.md can cite (flow-check verify refuses an empty cited file). One summary line
// per command is printed.
// The tree hash covers the working tree as it is (untracked files in, gitignored files out), without the task folder
// (its notes, EVIDENCE.md, log/ and card are written after the receipt; the receipt covers the change, not the notes;
// a task folder that is the repo itself leaves out only log/, REVIEW-CARD.md, STATUS and REVIEW.md) and without the
// queue's files for any task (tasks/*/STATUS, REVIEW.md, REVIEW-CARD.md, log/queue.jsonl, log/queue/**), which
// tools/queue.mjs writes while the task waits. The queue keeps the task folder in the main checkout, outside the
// worktree, so there it is outside the hash anyway. It is built in a temporary index
// (GIT_INDEX_FILE), never the real one, before the commands and again after; a command that changed the tree makes
// the receipt not valid ("verify changed the tree").
// Writes <task-dir>/log/verify-receipt.json: {version, tree, head, at, repo (relative to the task dir), commands:
// [{cmd, exit, ms, log, sha256}], passed}. Exit 0 when every command exits 0 and the tree held; 1 otherwise; 2 bad input.
// `check` prints the reason the receipt does not hold (or "receipt ok") and exits 0 / 1; 2 bad input.
// Module: receiptProblem(taskDir, repoDir) → null, or "no receipt", "receipt unreadable", "a verify command failed:
// <cmd>", "verify changed the tree", "log changed after verify: <file>", "receipt is for another tree".
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const AFTER_RECEIPT = ['log', 'REVIEW-CARD.md', 'STATUS', 'REVIEW.md'];
// Written by tools/queue.mjs and review-card.mjs for any task while this one waits; never part of a change.
const QUEUE_FILES = ['tasks/*/STATUS', 'tasks/*/REVIEW.md', 'tasks/*/REVIEW-CARD.md', 'log/queue.jsonl', 'log/queue/**'];
const RECEIPT = join('log', 'verify-receipt.json');

// Git with the caller's GIT_* pointers removed, so a hook environment cannot aim us at another repo or index.
function git(repo, args, extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR)$/.test(k)));
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...env, ...extraEnv }, maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || '').trim().split('\n')[0]}`);
  return r.stdout.trim();
}

/** The repo's top folder, or null when the folder is not inside a git work tree. */
export function repoTop(dir) {
  try { return realpathSync(git(dir, ['rev-parse', '--show-toplevel'])); } catch { return null; }
}

/** Hash of the working tree as it is, built in a throwaway index; the task's after-receipt files are left out. */
export function treeHash(taskDir, repoDir) {
  const top = repoTop(repoDir);
  if (!top) throw new Error(`not a git repo: ${repoDir}`);
  const rel = existsSync(taskDir) ? relative(top, realpathSync(taskDir)) : relative(top, resolve(taskDir));
  const inside = rel === '' || !(rel === '..' || rel.startsWith('..' + sep) || rel.startsWith(sep));
  const prefix = rel === '' ? '' : rel.split(sep).join('/') + '/';
  const excludes = [
    ...(inside ? (rel === '' ? AFTER_RECEIPT.map((f) => `:(top,exclude,literal)${f}`) : [`:(top,exclude,literal)${prefix.slice(0, -1)}`]) : []),
    ...QUEUE_FILES.map((g) => `:(top,exclude,glob)${g}`),
  ];
  const tmp = mkdtempSync(join(tmpdir(), 'verify-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index') };
    git(top, ['add', '-A', '--', ':(top)', ...excludes], env);
    return git(top, ['write-tree'], env);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The commands to run: after `--`, else VERIFY lines, else ./verify; null when there are none. */
export function commands(taskDir, repoDir, argv = []) {
  if (argv.length) return [{ cmd: argv.map(quote).join(' '), argv }];
  const file = join(taskDir, 'VERIFY');
  if (existsSync(file)) {
    const lines = readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (lines.length) return lines.map((cmd) => ({ cmd, argv: ['/bin/sh', '-c', cmd] }));
  }
  const own = join(repoDir, 'verify');
  try { if (statSync(own).isFile()) { accessSync(own, constants.X_OK); return [{ cmd: './verify', argv: [own] }]; } } catch { /* not there */ }
  return null;
}

const quote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

// Runs one command with its output going straight into the log file; on timeout the whole process group is killed.
function runOne({ argv }, repo, log, timeoutMs) {
  return new Promise((done) => {
    const fd = openSync(log, 'w');
    const t0 = Date.now();
    let timedOut = false;
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd: repo, stdio: ['ignore', fd, fd], detached: true });
    } catch (e) {
      writeFileSync(fd, `could not start: ${e.message}\n`); closeSync(fd);
      return done({ exit: 127, ms: Date.now() - t0 });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); try { writeFileSync(fd, `could not start: ${e.message}\n`); closeSync(fd); } catch { /* closed */ } done({ exit: 127, ms: Date.now() - t0 }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) writeFileSync(fd, `\nverify-run: killed after ${timeoutMs / 1000} s\n`);
      const exit = timedOut ? 124 : code ?? (signal ? 128 : 1), ms = Date.now() - t0;
      try { writeFileSync(fd, `verify-run: exit ${exit} after ${ms} ms\n`); closeSync(fd); } catch { /* closed */ }
      done({ exit, ms, ...(timedOut && { timedOut: true }) });
    });
  });
}

/** Runs the verify commands and writes the receipt; returns {receipt, problem}. */
export async function verifyRun(taskDir, repoDir, { argv = [], timeout = 900 } = {}) {
  const list = commands(taskDir, repoDir, argv);
  if (!list) return { error: 'no verify command' };
  const before = treeHash(taskDir, repoDir);
  let head = null;
  try { head = git(repoDir, ['rev-parse', '--verify', '-q', 'HEAD']); } catch { /* no commit yet */ }
  mkdirSync(join(taskDir, 'log'), { recursive: true });
  const at = new Date().toISOString();
  const out = [];
  for (const [i, c] of list.entries()) {
    const log = `log/verify-${i + 1}.log`;
    const r = await runOne(c, repoDir, join(taskDir, log), timeout * 1000);
    out.push({ cmd: c.cmd, exit: r.exit, ms: r.ms, log, sha256: sha256(join(taskDir, log)), ...(r.timedOut && { timedOut: true }) });
  }
  const after = treeHash(taskDir, repoDir);
  const changed = after !== before;
  const repo = relative(resolve(taskDir), resolve(repoDir)).split(sep).join('/') || '.';
  const receipt = {
    version: 1, tree: before, head, at, repo, commands: out,
    passed: !changed && out.every((c) => c.exit === 0),
    ...(changed && { treeAfter: after, problem: 'verify changed the tree' }),
  };
  writeFileSync(join(taskDir, RECEIPT), JSON.stringify(receipt, null, 1) + '\n');
  return { receipt };
}

/** null when the receipt holds for the tree as it is now, else a short reason. */
export function receiptProblem(taskDir, repoDir = process.cwd()) {
  const file = join(taskDir, RECEIPT);
  if (!existsSync(file)) return 'no receipt';
  let r;
  try { r = JSON.parse(readFileSync(file, 'utf8')); } catch { return 'receipt unreadable'; }
  if (r?.version !== 1 || typeof r.tree !== 'string' || !Array.isArray(r.commands) || !r.commands.length) return 'receipt unreadable';
  const failed = r.commands.find((c) => c.exit !== 0);
  if (failed) return `a verify command failed: ${failed.cmd}`;
  if (r.treeAfter && r.treeAfter !== r.tree) return 'verify changed the tree';
  if (r.passed !== true) return 'receipt unreadable';
  for (const c of r.commands) {
    const log = join(taskDir, String(c.log));
    if (!existsSync(log) || sha256(log) !== c.sha256) return `log changed after verify: ${c.log}`;
  }
  let now;
  try { now = treeHash(taskDir, repoDir); } catch (e) { return e.message; }
  return now === r.tree ? null : 'receipt is for another tree';
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const usage = 'usage: node tools/verify-run.mjs <task-dir> [--repo <dir>] [--timeout <s>] [-- <command> [args...]]\n'
    + '       node tools/verify-run.mjs check <task-dir> [--repo <dir>]';
  const all = process.argv.slice(2);
  const dd = all.indexOf('--');
  const a = dd >= 0 ? all.slice(0, dd) : all;
  const argv = dd >= 0 ? all.slice(dd + 1) : [];
  const opt = (name, def) => { const i = a.indexOf(name); return i >= 0 ? a.splice(i, 2)[1] : def; };
  const repo = resolve(opt('--repo', process.cwd()));
  const timeout = Number(opt('--timeout', 900));
  const isCheck = a[0] === 'check';
  const taskDir = isCheck ? a[1] : a[0];
  const bad = (msg) => { console.error(`${msg}\n${usage}`); process.exit(2); };
  if (!taskDir || taskDir.startsWith('--') || a.length > (isCheck ? 2 : 1)) bad('bad arguments');
  if (!existsSync(taskDir) || !statSync(taskDir).isDirectory()) bad(`no task folder: ${taskDir}`);
  if (!(timeout > 0)) bad('--timeout needs a number of seconds > 0');
  if (!repoTop(repo)) bad(`not a git repo: ${repo}`);
  if (dd >= 0 && !argv.length) bad('nothing after --');
  if (isCheck) {
    const p = receiptProblem(resolve(taskDir), repo);
    console.log(p ?? 'receipt ok');
    process.exit(p ? 1 : 0);
  }
  const { error, receipt } = await verifyRun(resolve(taskDir), repo, { argv, timeout });
  if (error) bad(error);
  for (const [i, c] of receipt.commands.entries()) {
    const shown = c.cmd.length > 80 ? c.cmd.slice(0, 77) + '...' : c.cmd;
    console.log(`${c.exit === 0 ? 'PASS' : 'FAIL'} ${i + 1} · exit ${c.exit}${c.timedOut ? ' (timeout)' : ''} · ${c.ms} ms · ${c.log} · ${shown}`);
  }
  if (receipt.problem) console.log(`NOT VALID: ${receipt.problem}`);
  console.log(`receipt ${receipt.passed ? 'passed' : 'failed'} · tree ${receipt.tree.slice(0, 12)} · ${join(taskDir, RECEIPT)}`);
  process.exit(receipt.passed ? 0 : 1);
}
