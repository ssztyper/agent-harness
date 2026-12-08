#!/usr/bin/env node
// Approvals that fit one exact act, one policy revision and a short time. A yes given for "send this mail" must not
// send a different mail, must not outlive a policy change (the owner said yes under the old rules), must not be
// reused for a second run, and must not wait in a log for a week until someone replays it.
// An approval: {"id","act","fp","revision","by","at","expires_at"} in log/approvals.jsonl; a use: {"use":"<id>","at"}.
// The fingerprint covers the act, the outbox key, the exact command and the sha256 of every argument that is an existing
// file, so one changed argument, or a script swapped after the yes (`sh send.sh`), needs a new yes.
// Options are read only before `--`; everything after it is the command, word for word.
// A grant from the CLI needs a person: a terminal where they type the fingerprint's first 8 characters, or a one-time
// token file that workers/phone/decide.sh writes after the phone's yes (0600, in a 0700 folder, at most 2 minutes old,
// naming exactly this act and fingerprint; deleted on use). Threat model: this stops a script or an agent that calls
// grant on its own; a process of the same user that is determined to forge can write a token or drive a pseudo-terminal.
// Only another user account holding the log stops that.
// module: import { fingerprint, grant, admit } from './approve.mjs'
// cli:    node tools/approve.mjs fingerprint <act> <key> -- <command> [args...]
//         node tools/approve.mjs grant <policy.json> <act> <fp> --by <name> [--ttl 15m] [--log log/approvals.jsonl] [--token <file>]
//         node tools/approve.mjs check <policy.json> <act> <fp> [--log ...]   exit 0 usable, 6 not (reason on stderr)
// Bump "revision" in the policy file whenever any level changes: every approval given before stops working.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_LOG = 'log/approvals.jsonl';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** [argument, sha256] for every argument that names an existing regular file (relative to cwd). */
function filesIn(command, cwd) {
  return command.flatMap((arg) => {
    try { const p = resolve(cwd, arg); return statSync(p).isFile() ? [[arg, sha256(readFileSync(p))]] : []; } catch { return []; }
  });
}

export function fingerprint(act, key, command, cwd = process.cwd()) {
  const files = filesIn(command, cwd);
  return sha256(JSON.stringify(files.length ? [act, key, command, files] : [act, key, command])).slice(0, 16);
}

/** "15m", "2h", "30s" or plain seconds → milliseconds; anything else is refused. */
export function ttlMs(s) {
  const m = String(s).match(/^(\d+)([smh]?)$/);
  if (!m || Number(m[1]) <= 0) throw new Error(`ttl ${s}: expected e.g. 90s, 15m or 2h`);
  return Number(m[1]) * { '': 1000, s: 1000, m: 60000, h: 3600000 }[m[2]];
}

const entries = (log) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);
const append = (log, e) => { mkdirSync(dirname(log), { recursive: true }); appendFileSync(log, JSON.stringify(e) + '\n'); };

/** A policy's revision; a table without one cannot carry approvals (nothing would ever make them stale). */
export function revisionOf(policy) {
  if (!Number.isInteger(policy?.revision)) throw new Error('policy has no whole-number "revision"; add one before approvals can be tied to it');
  return policy.revision;
}

export function grant(log, policy, act, fp, by, ttl = '15m', now = Date.now()) {
  if (!by) throw new Error('an approval must name who gave it (--by)');
  const e = { id: randomBytes(6).toString('hex'), act, fp, revision: revisionOf(policy), by, at: new Date(now).toISOString(), expires_at: new Date(now + ttlMs(ttl)).toISOString() };
  append(log, e);
  return e;
}

/** { ok: true, approval } for the newest unused, unexpired approval of exactly this act + fp under the current
 *  revision; otherwise { ok: false, reason } naming the first thing that is wrong. */
export function admit(log, policy, act, fp, now = Date.now()) {
  const all = entries(log);
  const used = new Set(all.filter((e) => e.use).map((e) => e.use));
  const mine = all.filter((e) => e.id && e.act === act && e.fp === fp).reverse();
  if (!mine.length) return { ok: false, reason: `no approval for ${act} ${fp}; ask the owner (workers/phone/decide.sh --grant)` };
  const rev = revisionOf(policy);
  const fresh = mine.filter((e) => !used.has(e.id));
  if (!fresh.length) return { ok: false, reason: `the approval for ${act} ${fp} was already used; one yes covers one run` };
  const current = fresh.filter((e) => e.revision === rev);
  if (!current.length) return { ok: false, reason: `the policy changed since the approval (revision ${fresh[0].revision} → ${rev}); ask again` };
  const live = current.find((e) => Date.parse(e.expires_at) > now);
  if (!live) return { ok: false, reason: `the approval for ${act} ${fp} expired at ${current[0].expires_at}; ask again` };
  return { ok: true, approval: live };
}

class NoPerson extends Error {}

/** A token written by decide.sh after the phone's yes: this user's, 0600 in a 0700 folder, fresh, for exactly act + fp. */
export function useToken(file, act, fp, now = Date.now()) {
  const f = resolve(file);
  const own = (st) => !process.getuid || st.uid === process.getuid();
  let st, dir;
  try { st = lstatSync(f); dir = lstatSync(dirname(f)); } catch { throw new NoPerson(`token ${file} does not exist`); }
  if (!st.isFile() || !own(st) || (st.mode & 0o077)) throw new NoPerson(`token ${file} must be a regular file of this user with mode 0600`);
  if (!dir.isDirectory() || !own(dir) || (dir.mode & 0o077)) throw new NoPerson(`token ${file} must sit in a folder of this user with mode 0700`);
  if (now - st.mtimeMs > 120000) { rmSync(f, { force: true }); throw new NoPerson(`token ${file} is older than 2 minutes`); }
  let t;
  try { t = JSON.parse(readFileSync(f, 'utf8')); } catch { t = {}; }
  rmSync(f, { force: true }); // one use, whatever happens next
  if (t.act !== act || t.fp !== fp || !/^[0-9a-f]{32}$/.test(t.nonce ?? '')) throw new NoPerson('token names another act or fingerprint');
}

/** A person said yes: the token from decide.sh, or the fingerprint typed in a terminal. Throws NoPerson otherwise. */
function consent(act, fp, token) {
  if (token) return useToken(token, act, fp);
  if (!process.stdin.isTTY) throw new NoPerson('grant needs a person: run it in a terminal and type the fingerprint, or answer on the phone (workers/phone/decide.sh --grant)');
  process.stderr.write(`Approve ${act} ${fp}? Type its first 8 characters to approve: `);
  const typed = spawnSync('sh', ['-c', 'read -r x </dev/tty; printf %s "$x"'], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] }).stdout.trim();
  if (typed !== String(fp).slice(0, 8)) throw new NoPerson('not approved: the typed fingerprint did not match');
}

/** Mark an approval used before the effect starts, so a crash mid-effect cannot reuse it. */
export const spend = (log, approval) => append(log, { use: approval.id, at: new Date().toISOString() });

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const all = process.argv.slice(2);
  const cut = all.indexOf('--');
  const a = cut >= 0 ? all.slice(0, cut) : all.slice(); // options only before `--`; after it, the command word for word
  const command = cut >= 0 ? all.slice(cut + 1) : null;
  const opt = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : d; };
  const log = opt('--log', DEFAULT_LOG), by = opt('--by'), ttl = opt('--ttl', '15m'), token = opt('--token');
  const [cmd, ...rest] = a;
  try {
    if (cmd === 'fingerprint') {
      if (rest.length !== 2 || !command?.length) throw new Error('usage: approve.mjs fingerprint <act> <key> -- <command> [args...]');
      console.log(fingerprint(rest[0], rest[1], command));
    } else if (cmd === 'grant' && rest.length === 3 && !command) {
      const policy = JSON.parse(readFileSync(rest[0], 'utf8'));
      revisionOf(policy); ttlMs(ttl);
      if (!by) throw new Error('an approval must name who gave it (--by)');
      consent(rest[1], rest[2], token);
      const e = grant(log, policy, rest[1], rest[2], by, ttl);
      console.log(`approved ${e.act} ${e.fp} by ${e.by} under revision ${e.revision} until ${e.expires_at}`);
    } else if (cmd === 'check' && rest.length === 3) {
      const r = admit(log, JSON.parse(readFileSync(rest[0], 'utf8')), rest[1], rest[2]);
      if (!r.ok) { console.error(r.reason); process.exit(6); }
      console.log(`usable: ${r.approval.id} by ${r.approval.by} until ${r.approval.expires_at}`);
    } else {
      console.error('usage: approve.mjs fingerprint|grant|check (see the header of this file)');
      process.exit(2);
    }
  } catch (e) { console.error(e.message); process.exit(e instanceof NoPerson ? 4 : 2); }
}
