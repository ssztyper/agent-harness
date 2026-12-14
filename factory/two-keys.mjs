#!/usr/bin/env node
// Two keys. A version of a subject (an agent's folder, a
// skill's folder) is one fingerprint over all its files. A candidate goes live only when BOTH keys name exactly that
// fingerprint: a recorded check result with no everyday and no sealed failure (written by factory/sealed.mjs into the
// sealed folder; a sealed command run counts only when it ran through the OS wall, never one marked walled:false), and a person's approval (typed in a terminal or given on the phone). Results and approvals live in the
// sealed folder, so an agent started through `sealed.mjs off` can neither write its own pass nor its own approval.
// Every key line is signed (HMAC-SHA256) with <sealed>/keys/.secret (0600, made on first use) and checked field by field
// when read: a line appended by hand, or by a process that cannot read the secret, is not a key.
// Threat model: the wall keeps a walled agent from the folder and its secret. Any process of this user that runs
// OUTSIDE the wall (Main, a script, a `script` pseudo-terminal typing the version) can still read the secret and forge
// a key; only another user account or another machine stops that. `approve --phone` (decide.sh) is the stronger key.
// A version holds only regular files and folders: a symlink, socket or fifo is refused, because a link is not
// fingerprinted by its target and would be copied live as a link.
// Before keeping, the live version is saved, so one command puts it back. One word changed after the checks ran is a
// different version, and neither key fits any more.
//   node factory/two-keys.mjs status  <candidate-dir>
//   node factory/two-keys.mjs approve <candidate-dir> --by "<name>" [--phone]
//   node factory/two-keys.mjs keep    <candidate-dir> --live <dir>
//   node factory/two-keys.mjs restore --live <dir> [--list]
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// A pinned copy (<sealed>/bin, written by `sealed.mjs pin`) knows its project from pin.json and its sealed folder from
// where it lies; no environment variable can point it elsewhere.
const PIN = (() => { try { return JSON.parse(readFileSync(join(HERE, 'pin.json'), 'utf8')); } catch { return null; } })();
export const pinnedCopy = Boolean(PIN);
const PROJECT = PIN?.project ? resolve(PIN.project) : process.env.SEALED_PROJECT ? resolve(process.env.SEALED_PROJECT) : resolve(HERE, '..');
const DECIDE = process.env.DECIDE || join(PROJECT, 'workers', 'phone', 'decide.sh');
/** The root every default sealed folder lives under; the wall covers all of it, not only this project's folder. */
export const SEALED_ROOT = join(homedir(), '.sealed');

/** The sealed folder: $SEALED_DIR or ~/.sealed/<project name>; never inside the project (the agent could read it there). */
export function sealedDir() {
  const d = PIN ? resolve(HERE, '..') : resolve(process.env.SEALED_DIR || join(SEALED_ROOT, basename(PROJECT)));
  if (d === PROJECT || d.startsWith(PROJECT + sep)) throw new Error(`sealed folder ${d} is inside the project ${PROJECT}; move it outside`);
  return d;
}
/** Folders the wall refuses: the sealed folder and all of ~/.sealed, so a worktree with another name cannot point its
 *  agent at an empty folder while the real cases sit next door. */
export const wallDirs = () => [...new Set([sealedDir(), SEALED_ROOT])];
const keysDir = () => join(sealedDir(), 'keys');
const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);

/** Sorted keys, so a signature does not depend on key order. */
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));

/** The signing secret: <sealed>/keys/.secret, 0600, owned by this user, made on first use. A loose or foreign one is refused. */
function secret(create) {
  const f = join(keysDir(), '.secret');
  if (!existsSync(f)) {
    if (!create) return null;
    mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
    try { const fd = openSync(f, 'wx', 0o600); writeSync(fd, randomBytes(32).toString('hex')); closeSync(fd); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const st = lstatSync(f);
  if (!st.isFile() || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) throw new Error(`${f} must be a regular file of this user with mode 0600; refusing to sign or trust keys with it`);
  return readFileSync(f, 'utf8').trim();
}
const macOf = (key, entry) => { const { mac, ...rest } = entry; return createHmac('sha256', key).update(canonical(rest)).digest('hex'); };
const signed = (entry) => ({ ...entry, mac: macOf(secret(true), entry) });
function macOk(key, e) {
  if (!key || typeof e.mac !== 'string' || !/^[0-9a-f]{64}$/.test(e.mac)) return false;
  return timingSafeEqual(Buffer.from(e.mac, 'hex'), Buffer.from(macOf(key, e), 'hex'));
}
const isFp = (v) => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v);
const isAt = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v));
const isCount = (c) => c && typeof c === 'object' && Number.isInteger(c.passed) && Number.isInteger(c.total) && c.passed >= 0 && c.passed <= c.total;
/** A result line counts only with every field in shape and a valid signature. */
export const validResult = (key, r) => Boolean(r) && isFp(r.fp) && isAt(r.at) && isCount(r.everyday) && isCount(r.sealed)
  && (r.walled === undefined || typeof r.walled === 'boolean') && macOk(key, r);
/** An approval line counts only with fp, at, a named person, how ∈ {terminal, phone} and a valid signature. */
export const validApproval = (key, a) => Boolean(a) && isFp(a.fp) && isAt(a.at) && typeof a.by === 'string' && a.by.trim().length > 0 && a.by.length <= 100
  && ['terminal', 'phone'].includes(a.how) && macOk(key, a);

/** Every file under dir, relative and sorted; anything that is not a regular file or folder is refused, not skipped. */
function filesOf(dir, base = dir) {
  return readdirSync(dir).sort((a, b) => a.localeCompare(b)).flatMap((name) => {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) return filesOf(p, base);
    if (st.isFile()) return [relative(base, p)];
    throw new Error(`refused: ${p} is ${st.isSymbolicLink() ? 'a symlink' : 'not a regular file (socket, fifo or device)'}; a version holds only regular files and folders`);
  });
}

/** sha256 over every file's relative path and bytes, sorted; 16 hex characters. */
export function fingerprint(dir) {
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`refused: ${dir} is a symlink; name the folder itself`);
  const h = createHash('sha256');
  for (const f of filesOf(dir)) h.update(f).update('\0').update(readFileSync(join(dir, f))).update('\0');
  return h.digest('hex').slice(0, 16);
}

/** Written by sealed.mjs after a run: { fp, subject, everyday: {passed,total}, sealed: {passed,total} }. */
export function recordResult(entry) {
  mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
  appendFileSync(join(keysDir(), 'results.jsonl'), JSON.stringify(signed({ at: new Date().toISOString(), ...entry })) + '\n');
}

/** A sealed command run (kind eval) counts as key 1 only when it ran through the wall: without it the code under test
 *  could read the cases it was judged by. Any result marked walled:false is refused. */
export const UNWALLED = 'key 1 needs a walled sealed run';
const unwalled = (r) => r && (r.walled === false || (r.kind === 'eval' && r.walled !== true));
const clean = (r) => r && !unwalled(r) && r.sealed?.total > 0 && r.sealed.passed === r.sealed.total && (r.everyday?.passed ?? 0) === (r.everyday?.total ?? 0);

export function keys(fp) {
  const key = secret(false);
  const rs = lines(join(keysDir(), 'results.jsonl')).filter((r) => r?.fp === fp);
  const as = lines(join(keysDir(), 'approvals.jsonl')).filter((a) => a?.fp === fp);
  const result = rs.filter((r) => validResult(key, r)).at(-1) ?? null;
  const approval = as.filter((a) => validApproval(key, a)).at(-1) ?? null;
  const ignored = rs.filter((r) => !validResult(key, r)).length + as.filter((a) => !validApproval(key, a)).length;
  return { fp, result, checks: clean(result), approval, approved: Boolean(approval), ignored };
}

function approve(cand, by, phone) {
  const fp = fingerprint(cand);
  if (!by) return [2, 'approve needs --by "<name>": the approval names who gave it'];
  const k = keys(fp);
  const what = `${basename(cand)} version ${fp.slice(0, 8)} (checks: ${k.result ? `everyday ${k.result.everyday?.passed}/${k.result.everyday?.total}, sealed ${k.result.sealed?.passed}/${k.result.sealed?.total}` : 'none recorded'})`;
  if (phone) {
    const r = spawnSync(DECIDE, ['--source', 'two-keys', `Approve ${what} to go live?`, 'Approve', 'Deny'], { encoding: 'utf8' });
    if (r.status !== 0 || r.stdout.trim() !== 'Approve') return [1, `not approved on the phone (${r.stdout.trim() || `exit ${r.status}`})`];
  } else {
    // A person types the version's first 8 characters; a script or an agent without a terminal cannot.
    if (!process.stdin.isTTY) return [4, 'no terminal: a person approves by typing the version, or use --phone'];
    process.stdout.write(`Approve ${what}? Type ${fp.slice(0, 8)} to approve: `);
    const typed = spawnSync('bash', ['-c', 'read -r x </dev/tty; printf %s "$x"'], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] }).stdout.trim();
    if (typed !== fp.slice(0, 8)) return [1, 'not approved: the typed version did not match'];
  }
  mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
  appendFileSync(join(keysDir(), 'approvals.jsonl'), JSON.stringify(signed({ at: new Date().toISOString(), fp, by, how: phone ? 'phone' : 'terminal', subject: basename(cand) })) + '\n');
  return [0, `approved ${fp} by ${by}`];
}

const backupsOf = (live) => join(keysDir(), 'backups', createHash('sha256').update(resolve(live)).digest('hex').slice(0, 12));

function replaceContents(dst, src) {
  filesOf(src); // checked again right before the copy: only regular files and folders go live
  for (const e of readdirSync(dst)) rmSync(join(dst, e), { recursive: true, force: true });
  cpSync(src, dst, { recursive: true, dereference: false, verbatimSymlinks: true });
}

function keep(cand, live) {
  if (!live || !existsSync(live) || !statSync(live).isDirectory()) return [2, 'keep needs --live <dir> (the folder the candidate replaces)'];
  const fp = fingerprint(cand);
  const k = keys(fp);
  if (!k.checks && unwalled(k.result)) return [1, `refused: ${UNWALLED}; the result for ${fp} ran without the OS wall (--unwalled or SEALED_NO_WALL=1)`];
  if (!k.checks) return [1, `refused: no clean check result for ${fp} (${k.result ? `everyday ${k.result.everyday?.passed}/${k.result.everyday?.total}, sealed ${k.result.sealed?.passed}/${k.result.sealed?.total}` : 'no run recorded for this exact version'})`];
  if (!k.approved) return [1, `refused: no person approved ${fp}`];
  const old = fingerprint(live);
  const dir = join(backupsOf(live), `${Date.now()}-${old.slice(0, 8)}`);
  mkdirSync(dirname(dir), { recursive: true });
  cpSync(live, dir, { recursive: true, dereference: false, verbatimSymlinks: true });
  replaceContents(live, cand);
  appendFileSync(join(keysDir(), 'history.jsonl'), JSON.stringify({ at: new Date().toISOString(), live: resolve(live), from: old, to: fp, backup: dir, by: k.approval.by }) + '\n');
  return [0, `kept ${fp} in ${live}; old version ${old} saved (restore: two-keys.mjs restore --live ${live})`];
}

function restore(live, list) {
  const dir = backupsOf(live);
  const saved = existsSync(dir) ? readdirSync(dir).sort() : [];
  if (list) return [0, saved.length ? saved.join('\n') : 'no saved versions'];
  if (!saved.length) return [1, `no saved version for ${live}`];
  const pick = join(dir, saved.at(-1));
  const now = fingerprint(live);
  cpSync(live, join(dir, `${Date.now()}-${now.slice(0, 8)}-before-restore`), { recursive: true });
  replaceContents(live, pick);
  rmSync(pick, { recursive: true, force: true });
  appendFileSync(join(keysDir(), 'history.jsonl'), JSON.stringify({ at: new Date().toISOString(), live: resolve(live), from: now, to: fingerprint(live), restored: saved.at(-1) }) + '\n');
  return [0, `restored ${live} to ${fingerprint(live)}`];
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : undefined; };
  const flag = (n) => { const i = a.indexOf(n); return i >= 0 ? (a.splice(i, 1), true) : false; };
  const [cmd] = a.splice(0, 1);
  const live = opt('--live'), by = opt('--by'), phone = flag('--phone'), list = flag('--list');
  const cand = a[0] && resolve(a[0]);
  let out;
  try {
    if (cmd !== 'restore' && (!cand || !existsSync(cand))) out = [2, 'usage: two-keys.mjs status|approve|keep <candidate-dir> [...] | restore --live <dir> (see the header of this file)'];
    else if (cmd === 'status') { const k = keys(fingerprint(cand)); out = [k.checks && k.approved ? 0 : 1, `version ${k.fp}\n  key 1, checks: ${k.checks ? 'yes' : 'no'}${k.result ? ` (everyday ${k.result.everyday?.passed}/${k.result.everyday?.total}, sealed ${k.result.sealed?.passed}/${k.result.sealed?.total}, ${k.result.at}${unwalled(k.result) ? `; ${UNWALLED}, this one ran without the wall` : ''})` : ' (no run for this exact version)'}\n  key 2, person: ${k.approved ? `yes (${k.approval.by}, ${k.approval.how}, ${k.approval.at})` : 'no'}${k.ignored ? `\n  ignored: ${k.ignored} key line(s) for this version with a bad shape or signature (not written by this machine's two-keys or sealed run)` : ''}`]; }
    else if (cmd === 'approve') out = approve(cand, by, phone);
    else if (cmd === 'keep') out = keep(cand, live && resolve(live));
    else if (cmd === 'restore') out = live ? restore(resolve(live), list) : [2, 'restore needs --live <dir>'];
    else out = [2, 'usage: two-keys.mjs status|approve|keep|restore (see the header of this file)'];
  } catch (e) { out = [2, e.message]; }
  console.log(out[1]);
  process.exitCode = out[0];
}
