#!/usr/bin/env node
// Keyed side effects: a tiny outbox. An irreversible effect in a batch (send a mail, post a comment, charge)
// carries a key; the outbox runs it at most once per key and journals the outcome, so re-running a crashed
// batch skips what already happened instead of doing it twice.
// The journal is append-only JSONL: {"key","at","state":"started|done|failed", ...}. A key that started
// but never finished means the outcome is unknown (the run died mid-effect): it is refused, not retried,
// because a human must check whether the effect happened. A failed key (exit != 0) may be retried.
// module: import { once } from './outbox.mjs'; const r = await once('log/outbox.jsonl', 'mail-42', () => send());
// cli:    node tools/outbox.mjs <journal.jsonl> <key> -- <command> [args...]
//         runs the command once per key and prints its stdout; a repeat prints nothing to stdout, notes
//         the skip on stderr and exits 0. Exit 5 when the key's outcome is unknown, 2 on bad input.
// With a policy (--policy <table.json> --act <name>), the table decides first: alone runs, never is refused (exit 4),
// ask needs a usable approval for exactly this act, key and command (tools/approve.mjs: same policy revision, not
// expired, not used before); otherwise exit 6. The approval is spent before the effect starts, and the done entry
// carries a receipt (approval id, who, revision).
//         node tools/outbox.mjs <journal> <key> --policy <table.json> --act <name> [--approvals log/approvals.jsonl] -- <command>
// One runner per journal at a time.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admit, DEFAULT_LOG, fingerprint, spend } from './approve.mjs';
import { gate, loadPolicy } from './policy.mjs';

export class UnknownOutcome extends Error {}
export class NotAllowed extends Error { constructor(message, code) { super(message); this.code = code; } }

export function lastEntry(journal, key) {
  if (!existsSync(journal)) return undefined;
  let last;
  for (const line of readFileSync(journal, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // a torn last line from a crash is not an entry
    if (e.key === key) last = e;
  }
  return last;
}

const append = (journal, entry) => {
  mkdirSync(dirname(journal), { recursive: true });
  appendFileSync(journal, JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n');
};

// Returns { replayed, result }. fn's result must be JSON-serialisable; it is stored with the key.
// guard: { policy, act, fp, approvals } puts the effect behind the policy table and a fitting approval.
export async function once(journal, key, fn, guard) {
  const last = lastEntry(journal, key);
  if (last?.state === 'done') return { replayed: true, result: last.result };
  if (last?.state === 'started') {
    throw new UnknownOutcome(`outbox: ${key} started at ${last.at} and never finished; check by hand whether it happened, then append {"key":"${key}","state":"done"} or {"key":"${key}","state":"failed"}`);
  }
  let receipt;
  if (guard) {
    const { decision, reason } = gate(guard.policy, guard.act);
    if (decision === 'never') throw new NotAllowed(`outbox: ${guard.act} is never done: ${reason}`, 4);
    if (decision === 'ask') {
      const r = admit(guard.approvals ?? DEFAULT_LOG, guard.policy, guard.act, guard.fp);
      if (!r.ok) throw new NotAllowed(`outbox: ${key} needs a fresh approval: ${r.reason}`, 6);
      spend(guard.approvals ?? DEFAULT_LOG, r.approval);
      receipt = { approval: r.approval.id, by: r.approval.by, revision: r.approval.revision, fp: guard.fp };
    }
  }
  append(journal, { key, state: 'started', ...(receipt ? { receipt } : {}) });
  try {
    const result = await fn();
    append(journal, { key, state: 'done', result, ...(receipt ? { receipt } : {}) });
    return { replayed: false, result };
  } catch (e) {
    append(journal, { key, state: 'failed', error: String(e.message ?? e).slice(0, 300) });
    throw e;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const sep = args.indexOf('--');
  const head = sep >= 0 ? args.slice(0, sep) : args;
  const opt = (n) => { const i = head.indexOf(n); return i >= 0 ? head.splice(i, 2)[1] : undefined; };
  const policyFile = opt('--policy'), act = opt('--act'), approvals = opt('--approvals');
  const [journal, key] = head;
  const command = sep >= 0 ? args.slice(sep + 1) : [];
  if (head.length !== 2 || !journal || !key || !command.length || Boolean(policyFile) !== Boolean(act)) {
    console.error('usage: node tools/outbox.mjs <journal.jsonl> <key> [--policy <table.json> --act <name> [--approvals <log>]] -- <command> [args...]');
    process.exit(2);
  }
  let guard;
  if (policyFile) {
    try { guard = { policy: loadPolicy(policyFile), act, fp: fingerprint(act, key, command), approvals }; } catch (e) { console.error(e.message); process.exit(2); }
  }
  try {
    const { replayed } = await once(journal, key, () => {
      const r = spawnSync(command[0], command.slice(1), { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8' });
      if (r.error) throw r.error;
      process.stdout.write(r.stdout);
      if (r.status !== 0) throw new Error(`exit ${r.status}`);
      return { exit: 0, stdout: r.stdout.slice(0, 2000) };
    }, guard);
    if (replayed) console.error(`outbox: ${key} already done; skipped`);
  } catch (e) {
    console.error(e.message);
    process.exit(e instanceof UnknownOutcome ? 5 : e instanceof NotAllowed ? e.code : 1);
  }
}
