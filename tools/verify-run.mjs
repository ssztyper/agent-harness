#!/usr/bin/env node
// Verify receipt bound to the exact tree: a green verdict can never belong to an older diff.
//   node tools/verify-run.mjs <task-dir> [--repo <dir>] [--timeout <s>] [-- <command> [args...]]
//   node tools/verify-run.mjs check <task-dir> [--repo <dir>] [--expect-args -- <command> [args...]]
// Commands: the one after `--` (source 'args'); else each non-empty, non-# line of <task-dir>/VERIFY (source 'VERIFY',
// one shell command per line); else `./verify` in the repo when it is executable (source './verify'). Each runs in
// --repo (default: the cwd) with a timeout (default 900 s); stdout and stderr go only to <task-dir>/log/verify-<n>.log,
// never to the terminal, so a secret a test prints stays out of chat. Each log ends with "verify-run: exit <n> after
// <ms> ms", so a silent passing command still leaves a non-empty log that EVIDENCE.md can cite (flow-check verify
// refuses an empty cited file). One summary line per command is printed.
// Source binding: the receipt records its source and, for VERIFY or ./verify, the sha256 of that file; check refuses a
// changed file, and refuses an 'args' receipt when the task has verify commands of its own (a VERIFY line or an
// executable ./verify), because then the agent picked its own command. A trusted caller (queue done) that ran the
// task's command itself passes the same command to check with `--expect-args -- <command...>` (module:
// receiptProblem(taskDir, repoDir, { args: [...] })): the receipt must then be an 'args' receipt of exactly that command.
// Processes: each command runs in its own process group. When it exits (or times out), the whole group is killed, then
// verify-run waits 300 ms before it hashes the tree again. A process that escaped the group (setsid) but still holds an
// inherited descriptor makes the receipt not valid ("a process left running").
// The tree hash covers the working tree as it is: built in a temporary index (GIT_INDEX_FILE, never the real one)
// seeded from HEAD, so tracked files count even when they match .gitignore; untracked files are in, untracked ignored
// files are out. It leaves out the task folder (its notes, EVIDENCE.md, log/ and card are written after the receipt;
// the receipt covers the change, not the notes; a task folder that is the repo itself leaves out only log/,
// REVIEW-CARD.md, STATUS and REVIEW.md) and the queue's files for any task (tasks/*/STATUS, REVIEW.md, REVIEW-CARD.md,
// log/queue.jsonl, log/queue/**), which tools/queue.mjs writes while the task waits. The queue keeps the task folder in
// the main checkout, outside the worktree, so there it is outside the hash anyway. It is taken before the commands and
// again after; a command that changed the tree makes the receipt not valid ("verify changed the tree").
// Submodules: a submodule's commit is in the tree hash; uncommitted changes inside it are not, so a receipt does not hold
// while any submodule is dirty or not at its recorded commit.
// Not covered: a command that edits the tree and reverts it within the run (the hashes before and after match); a
// process that escaped the group and closed every inherited descriptor; files outside the repo, including the targets
// of symlinks that point outside it (the hash covers the link, not its target).
// Writes <task-dir>/log/verify-receipt.json: {version, tree, head, at, repo (relative to the task dir), source,
// sourceFile and sourceSha256 (VERIFY or ./verify only), commands: [{cmd, exit, ms, log, sha256}], passed}.
// Exit 0 when every command exits 0 and the tree held; 1 otherwise; 2 bad input.
// `check` prints the reason the receipt does not hold (or "receipt ok") and exits 0 / 1; 2 bad input.
// Module: leftOut(taskDir, top) → the left-out pathspecs (review-card's clean-tree check uses the same list);
// receiptProblem(taskDir, repoDir, { args }) → null, or "no receipt", "receipt unreadable", "a verify command
// failed: <cmd>", "verify changed the tree", "a process left running", "log changed after verify: <file>",
// "verify source changed: <VERIFY|verify>", "receipt is not from the task's verify commands", "a submodule has
// uncommitted changes", "receipt is for another tree".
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
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR)$/.test(k)));
function git(repo, args, extraEnv = {}) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...cleanEnv(), ...extraEnv }, maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || '').trim().split('\n')[0]}`);
  return r.stdout.trim();
}

/** The repo's top folder, or null when the folder is not inside a git work tree. */
export function repoTop(dir) {
  try { return realpathSync(git(dir, ['rev-parse', '--show-toplevel'])); } catch { return null; }
}

/** Pathspecs (from the repo top) of what the tree hash leaves out: the task folder and the queue's files. */
export function leftOut(taskDir, top) {
  const rel = existsSync(taskDir) ? relative(top, realpathSync(taskDir)) : relative(top, resolve(taskDir));
  const inside = rel === '' || !(rel === '..' || rel.startsWith('..' + sep) || rel.startsWith(sep));
  const prefix = rel === '' ? '' : rel.split(sep).join('/') + '/';
  return [
    ...(inside ? (rel === '' ? AFTER_RECEIPT.map((f) => `:(top,literal)${f}`) : [`:(top,literal)${prefix.slice(0, -1)}`]) : []),
    ...QUEUE_FILES.map((g) => `:(top,glob)${g}`),
  ];
}

/** Hash of the working tree as it is, built in a throwaway index; the task's after-receipt files are left out. */
export function treeHash(taskDir, repoDir) {
  const top = repoTop(repoDir);
  if (!top) throw new Error(`not a git repo: ${repoDir}`);
  const left = leftOut(taskDir, top);
  const tmp = mkdtempSync(join(tmpdir(), 'verify-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index') };
    // Seeded from HEAD so a tracked file that matches .gitignore stays in; the left-out paths are then dropped again,
    // so committing task notes does not move the hash.
    let head = null;
    try { head = git(top, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']); } catch { /* no commit yet */ }
    git(top, head ? ['read-tree', head] : ['read-tree', '--empty'], env);
    // Add everything, then drop the left-out paths from the index. Exclude pathspecs in `git add` fail when one names a
    // path under an ignored folder (log/ is ignored in most installs), so the paths are removed after the add instead.
    git(top, ['add', '-A', '--', ':(top)'], env);
    const drop = spawnSync('git', ['ls-files', '-z', '--', ...left], { cwd: top, env: { ...cleanEnv(), ...env }, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (drop.status !== 0) throw new Error(`git ls-files: ${String(drop.stderr).trim().split('\n')[0]}`);
    if (drop.stdout) {
      const r = spawnSync('git', ['update-index', '--force-remove', '-z', '--stdin'], { cwd: top, env: { ...cleanEnv(), ...env }, input: drop.stdout });
      if (r.status !== 0) throw new Error(`git update-index: ${String(r.stderr).trim().split('\n')[0]}`);
    }
    return git(top, ['write-tree'], env);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const SETTLE_MS = 300;

/** The commands to run with their source: after `--` ('args'), else VERIFY lines, else ./verify; null when none. */
export function commands(taskDir, repoDir, argv = []) {
  if (argv.length) return { source: 'args', list: [{ cmd: argvText(argv), argv }] };
  const file = join(taskDir, 'VERIFY');
  if (existsSync(file)) {
    const lines = readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (lines.length) return { source: 'VERIFY', file, list: lines.map((cmd) => ({ cmd, argv: ['/bin/sh', '-c', cmd] })) };
  }
  const own = join(repoDir, 'verify');
  try {
    if (statSync(own).isFile()) { accessSync(own, constants.X_OK); return { source: './verify', file: own, list: [{ cmd: './verify', argv: [own] }] }; }
  } catch { /* not there */ }
  return null;
}

const quote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
const argvText = (argv) => argv.map(quote).join(' ');

/** "a submodule has uncommitted changes" when any submodule is dirty, off its recorded commit or not checked out. */
export function submoduleProblem(repoDir) {
  const top = repoTop(repoDir);
  if (!top || !existsSync(join(top, '.gitmodules'))) return null;
  let status;
  try { status = git(top, ['submodule', 'status', '--recursive']); } catch { return 'a submodule has uncommitted changes'; }
  for (const line of status.split('\n').filter(Boolean)) {
    if (/^[+\-U]/.test(line)) return 'a submodule has uncommitted changes';
    const path = line.slice(1).trim().split(' ')[1];
    try { if (git(join(top, path), ['status', '--porcelain'])) return 'a submodule has uncommitted changes'; } catch { return 'a submodule has uncommitted changes'; }
  }
  return null;
}

// Runs one command with its output going straight into the log file. It gets its own process group, killed when the
// command exits or times out; an extra inherited pipe shows whether anything (even outside the group) still runs.
function runOne({ argv }, repo, log, timeoutMs) {
  return new Promise((done) => {
    const fd = openSync(log, 'w');
    const t0 = Date.now();
    let timedOut = false;
    let finished = false;
    let child;
    const finish = (r, note = '') => {
      if (finished) return;
      finished = true;
      try { writeFileSync(fd, `${note}verify-run: exit ${r.exit} after ${r.ms} ms\n`); closeSync(fd); } catch { /* closed */ }
      done(r);
    };
    try {
      child = spawn(argv[0], argv.slice(1), { cwd: repo, stdio: ['ignore', fd, fd, 'pipe'], detached: true });
    } catch (e) {
      writeFileSync(fd, `could not start: ${e.message}\n`);
      return finish({ exit: 127, ms: Date.now() - t0 });
    }
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
    let held = true;
    const tell = child.stdio[3];
    tell.on('data', () => {});
    tell.on('end', () => { held = false; });
    tell.on('close', () => { held = false; });
    tell.on('error', () => { held = false; });
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      try { writeFileSync(fd, `could not start: ${e.message}\n`); } catch { /* closed */ }
      tell.destroy();
      finish({ exit: 127, ms: Date.now() - t0 });
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const ms = Date.now() - t0;
      killGroup();
      setTimeout(() => {
        const left = held;
        tell.destroy();
        const exit = timedOut ? 124 : code ?? (signal ? 128 : 1);
        const note = (timedOut ? `\nverify-run: killed after ${timeoutMs / 1000} s\n` : '')
          + (left ? 'verify-run: a process outside the group still holds its descriptors\n' : '');
        finish({ exit, ms, ...(timedOut && { timedOut: true }), ...(left && { leftRunning: true }) }, note);
      }, SETTLE_MS);
    });
  });
}

/** Runs the verify commands and writes the receipt; returns {receipt} or {error}. */
export async function verifyRun(taskDir, repoDir, { argv = [], timeout = 900 } = {}) {
  const found = commands(taskDir, repoDir, argv);
  if (!found) return { error: 'no verify command' };
  const before = treeHash(taskDir, repoDir);
  const subBefore = submoduleProblem(repoDir);
  let head = null;
  try { head = git(repoDir, ['rev-parse', '--verify', '-q', 'HEAD']); } catch { /* no commit yet */ }
  const sourceSha256 = found.file ? sha256(found.file) : null;
  mkdirSync(join(taskDir, 'log'), { recursive: true });
  const at = new Date().toISOString();
  const out = [];
  for (const [i, c] of found.list.entries()) {
    const log = `log/verify-${i + 1}.log`;
    const r = await runOne(c, repoDir, join(taskDir, log), timeout * 1000);
    out.push({ cmd: c.cmd, exit: r.exit, ms: r.ms, log, sha256: sha256(join(taskDir, log)), ...(r.timedOut && { timedOut: true }), ...(r.leftRunning && { leftRunning: true }) });
  }
  const after = treeHash(taskDir, repoDir);
  const changed = after !== before;
  const left = out.some((c) => c.leftRunning);
  const sub = subBefore || submoduleProblem(repoDir);
  const problem = changed ? 'verify changed the tree' : left ? 'a process left running' : sub;
  const repo = relative(resolve(taskDir), resolve(repoDir)).split(sep).join('/') || '.';
  const receipt = {
    version: 1, tree: before, head, at, repo, source: found.source,
    ...(found.file && { sourceFile: found.source === 'VERIFY' ? 'VERIFY' : 'verify', sourceSha256 }),
    commands: out,
    passed: !problem && out.every((c) => c.exit === 0),
    ...(changed && { treeAfter: after }),
    ...(problem && { problem }),
  };
  writeFileSync(join(taskDir, RECEIPT), JSON.stringify(receipt, null, 1) + '\n');
  return { receipt };
}

/** null when the receipt holds for the tree as it is now, else a short reason. `args`: the command a trusted caller ran. */
export function receiptProblem(taskDir, repoDir = process.cwd(), { args } = {}) {
  const file = join(taskDir, RECEIPT);
  if (!existsSync(file)) return 'no receipt';
  let r;
  try { r = JSON.parse(readFileSync(file, 'utf8')); } catch { return 'receipt unreadable'; }
  if (r?.version !== 1 || typeof r.tree !== 'string' || !Array.isArray(r.commands) || !r.commands.length) return 'receipt unreadable';
  if (!['args', 'VERIFY', './verify'].includes(r.source)) return 'receipt unreadable';
  const failed = r.commands.find((c) => c.exit !== 0);
  if (failed) return `a verify command failed: ${failed.cmd}`;
  if (r.treeAfter && r.treeAfter !== r.tree) return 'verify changed the tree';
  if (r.commands.some((c) => c.leftRunning)) return 'a process left running';
  if (r.passed !== true) return r.problem === 'a submodule has uncommitted changes' ? r.problem : 'receipt unreadable';
  for (const c of r.commands) {
    const log = join(taskDir, String(c.log));
    if (!existsSync(log) || sha256(log) !== c.sha256) return `log changed after verify: ${c.log}`;
  }
  const own = commands(taskDir, repoDir);
  if (args) {
    if (r.source !== 'args' || r.commands.length !== 1 || r.commands[0].cmd !== argvText(args)) return "receipt is not from the task's verify commands";
  } else if (r.source === 'args') {
    if (own) return "receipt is not from the task's verify commands";
  } else {
    const name = r.source === 'VERIFY' ? 'VERIFY' : 'verify';
    const path = r.source === 'VERIFY' ? join(taskDir, 'VERIFY') : join(repoDir, 'verify');
    if (!existsSync(path) || sha256(path) !== r.sourceSha256) return `verify source changed: ${name}`;
    if (!own || own.source !== r.source) return "receipt is not from the task's verify commands";
  }
  const sub = submoduleProblem(repoDir);
  if (sub) return sub;
  let now;
  try { now = treeHash(taskDir, repoDir); } catch (e) { return e.message; }
  return now === r.tree ? null : 'receipt is for another tree';
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const usage = 'usage: node tools/verify-run.mjs <task-dir> [--repo <dir>] [--timeout <s>] [-- <command> [args...]]\n'
    + '       node tools/verify-run.mjs check <task-dir> [--repo <dir>] [--expect-args -- <command> [args...]]';
  const all = process.argv.slice(2);
  const dd = all.indexOf('--');
  const a = dd >= 0 ? all.slice(0, dd) : all;
  const argv = dd >= 0 ? all.slice(dd + 1) : [];
  const opt = (name, def) => { const i = a.indexOf(name); return i >= 0 ? a.splice(i, 2)[1] : def; };
  const flag = (name) => { const i = a.indexOf(name); return i >= 0 ? (a.splice(i, 1), true) : false; };
  const repo = resolve(opt('--repo', process.cwd()));
  const timeout = Number(opt('--timeout', 900));
  const expectArgs = flag('--expect-args');
  const isCheck = a[0] === 'check';
  const taskDir = isCheck ? a[1] : a[0];
  const bad = (msg) => { console.error(`${msg}\n${usage}`); process.exit(2); };
  if (!taskDir || taskDir.startsWith('--') || a.length > (isCheck ? 2 : 1)) bad('bad arguments');
  if (!existsSync(taskDir) || !statSync(taskDir).isDirectory()) bad(`no task folder: ${taskDir}`);
  if (!(timeout > 0)) bad('--timeout needs a number of seconds > 0');
  if (!repoTop(repo)) bad(`not a git repo: ${repo}`);
  if (dd >= 0 && !argv.length) bad('nothing after --');
  if (isCheck && (expectArgs !== (dd >= 0))) bad('check takes a command only with --expect-args -- <command>');
  if (!isCheck && expectArgs) bad('--expect-args belongs to check');
  if (isCheck) {
    const p = receiptProblem(resolve(taskDir), repo, expectArgs ? { args: argv } : {});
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
