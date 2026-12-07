#!/usr/bin/env node
// Approvals that fit one exact act, one policy revision and a short time. A yes given for "send this mail" must not
// send a different mail, must not outlive a policy change (the owner said yes under the old rules), must not be
// reused for a second run, and must not wait in a log for a week until someone replays it.
// An approval: {"id","act","fp","revision","by","at","expires_at"} in log/approvals.jsonl; a use: {"use":"<id>","at"}.
// The fingerprint covers the act, the outbox key and the exact command, so one changed argument needs a new yes.
// module: import { fingerprint, grant, admit } from './approve.mjs'
// cli:    node tools/approve.mjs fingerprint <act> <key> -- <command> [args...]
//         node tools/approve.mjs grant <policy.json> <act> <fp> --by <name> [--ttl 15m] [--log log/approvals.jsonl]
//         node tools/approve.mjs check <policy.json> <act> <fp> [--log ...]   exit 0 usable, 6 not (reason on stderr)
// Bump "revision" in the policy file whenever any level changes: every approval given before stops working.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_LOG = 'log/approvals.jsonl';

export const fingerprint = (act, key, command) =>
  createHash('sha256').update(JSON.stringify([act, key, command])).digest('hex').slice(0, 16);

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

/** Mark an approval used before the effect starts, so a crash mid-effect cannot reuse it. */
export const spend = (log, approval) => append(log, { use: approval.id, at: new Date().toISOString() });

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const opt = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : d; };
  const log = opt('--log', DEFAULT_LOG), by = opt('--by'), ttl = opt('--ttl', '15m');
  const [cmd, ...rest] = a;
  try {
    if (cmd === 'fingerprint') {
      const sep = rest.indexOf('--');
      if (sep !== 2) throw new Error('usage: approve.mjs fingerprint <act> <key> -- <command> [args...]');
      console.log(fingerprint(rest[0], rest[1], rest.slice(3)));
    } else if (cmd === 'grant' && rest.length === 3) {
      const e = grant(log, JSON.parse(readFileSync(rest[0], 'utf8')), rest[1], rest[2], by, ttl);
      console.log(`approved ${e.act} ${e.fp} by ${e.by} under revision ${e.revision} until ${e.expires_at}`);
    } else if (cmd === 'check' && rest.length === 3) {
      const r = admit(log, JSON.parse(readFileSync(rest[0], 'utf8')), rest[1], rest[2]);
      if (!r.ok) { console.error(r.reason); process.exit(6); }
      console.log(`usable: ${r.approval.id} by ${r.approval.by} until ${r.approval.expires_at}`);
    } else {
      console.error('usage: approve.mjs fingerprint|grant|check (see the header of this file)');
      process.exit(2);
    }
  } catch (e) { console.error(e.message); process.exit(2); }
}
