#!/usr/bin/env node
// Ticket claims for agents that work tickets alone: who holds a ticket, in which state, how many tries it had, and
// whether a finished change may merge without a person. States (each maps to a label in the config, so a runner can
// mirror them on GitHub, GitLab or a board):
//   ready → in-progress → qa → merge-queue → done
//   in-progress / qa / merge-queue → claim-reset (released, QA said no, CI red, claim or CI wait expired) → in-progress
//   any reset past maxAttempts (counted inside attemptWindowHours), or a ticket by someone outside the team → needs-human
// Why it is code: two agents that both "see" a free ticket work it twice, an agent that fails forever burns money,
// a ticket written by a stranger is text from outside (data, not instructions), and "small and green, merge it"
// drifts when it lives in a prompt.
//   node tools/claim.mjs [--store log/claims.json] [--config runner.json] <command>
//     claim <ticket> --agent <id> --author <login>    take a ticket (exit 0) or say why not (exit 4)
//     move <ticket> <state> --agent <id> [--by <who>]  one step; qa → merge-queue needs --by, a reviewer that is not the agent
//     release <ticket> --agent <id> [--why <text>]    give it back (claim-reset)
//     sweep                                          expired claims and CI waits → claim-reset (or needs-human)
//     merge-check <ticket> --files <n> --qa approved|pending|rejected --ci green|red|pending
//                                                    exit 0 merge alone (tier named), 3 ask a person, 5 wait, 6 reset
//     reopen <ticket> --by <person>                  needs-human → ready; a person's act (policy: never for an agent)
//     show [<ticket>]
// Every command prints one JSON line: { ticket, state, label, ... } or { error }. Exit 2 on bad input.
// The store is a JSON file changed under a lock folder (<store>.lock, atomic mkdir), so parallel agents queue;
// a lock older than 30 s is taken over. Time comes from CLAIM_NOW (ISO) when set, for tests.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATES = ['ready', 'in-progress', 'qa', 'merge-queue', 'done', 'claim-reset', 'needs-human'];
// Moves an agent may ask for with `move`; claim, release, sweep and reopen make the others.
const MOVES = { 'in-progress': ['qa'], qa: ['merge-queue', 'claim-reset'], 'merge-queue': ['done', 'claim-reset'] };

export const DEFAULTS = {
  maxAttempts: 3,
  attemptWindowHours: 72,
  claimTtlMinutes: 120,
  ci: { maxWaitMinutes: 45 },
  team: [],
  labels: Object.fromEntries(STATES.map((s) => [s, `agent:${s}`])),
  automerge: { tiers: [] },
};

export function loadConfig(file) {
  const c = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const cfg = { ...DEFAULTS, ...c, ci: { ...DEFAULTS.ci, ...c.ci }, labels: { ...DEFAULTS.labels, ...c.labels }, automerge: { ...DEFAULTS.automerge, ...c.automerge } };
  for (const k of ['maxAttempts', 'attemptWindowHours', 'claimTtlMinutes']) if (!(Number.isFinite(cfg[k]) && cfg[k] > 0)) throw new Error(`config: ${k} must be a positive number`);
  if (!(Number.isFinite(cfg.ci.maxWaitMinutes) && cfg.ci.maxWaitMinutes > 0)) throw new Error('config: ci.maxWaitMinutes must be a positive number');
  if (!Array.isArray(cfg.team)) throw new Error('config: team must be a list of logins');
  if (!Array.isArray(cfg.automerge.tiers)) throw new Error('config: automerge.tiers must be a list');
  for (const t of cfg.automerge.tiers) {
    if (!t?.name) throw new Error('config: every automerge tier needs a name');
    for (const k of Object.keys(t)) if (!['name', 'qa', 'ci', 'maxFiles', 'authors'].includes(k)) throw new Error(`config: tier "${t.name}" has unknown key "${k}" (a criterion nobody checks would pass silently)`);
    if (t.authors !== undefined && !(t.authors === 'team' || Array.isArray(t.authors))) throw new Error(`config: tier "${t.name}": authors is "team" or a list`);
  }
  return cfg;
}

const now = () => (process.env.CLAIM_NOW ? new Date(process.env.CLAIM_NOW) : new Date());
const minutes = (a, b) => (new Date(b) - new Date(a)) / 60000;

/** Run fn(store) with the store file locked; fn returns [result, changed]. */
export function withStore(file, fn) {
  const lockDir = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  const until = Date.now() + 10000;
  for (;;) {
    try { mkdirSync(lockDir); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - statSync(lockDir).mtimeMs > 30000) { rmSync(lockDir, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > until) throw new Error(`store is locked (${lockDir}); another agent holds it`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 30);
    }
  }
  try {
    const store = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { tickets: {} };
    if (!store.tickets || typeof store.tickets !== 'object') throw new Error(`${file}: no "tickets" object`);
    const [result, changed] = fn(store);
    if (changed) { writeFileSync(`${file}.tmp`, JSON.stringify(store, null, 2) + '\n'); renameSync(`${file}.tmp`, file); }
    return result;
  } finally { rmSync(lockDir, { recursive: true, force: true }); }
}

/** Tries inside the window, the one that just ended included. */
const recentTries = (t, cfg, at) => (t.attempts ?? []).filter((a) => (at - new Date(a)) / 3600000 <= cfg.attemptWindowHours).length;

function record(t, state, at, extra = {}) {
  t.state = state;
  t.history = [...(t.history ?? []), { at: at.toISOString(), state, ...extra }].slice(-50);
}

/** A claim ends: back to claim-reset, or to needs-human when the tries are used up. */
function reset(t, cfg, at, why) {
  const tries = recentTries(t, cfg, at);
  delete t.agent; delete t.expires; delete t.ciSince;
  if (tries >= cfg.maxAttempts) record(t, 'needs-human', at, { why: `${why}; ${tries} tries in ${cfg.attemptWindowHours} h (max ${cfg.maxAttempts})` });
  else record(t, 'claim-reset', at, { why });
}

const view = (id, t, cfg, extra = {}) => ({ ticket: id, state: t.state, label: cfg.labels[t.state], agent: t.agent ?? null, tries: (t.attempts ?? []).length, ...extra });

/** Expired claims and CI waits in the store end; returns the tickets touched. */
function sweepStore(store, cfg, at) {
  const touched = [];
  for (const [id, t] of Object.entries(store.tickets)) {
    if (t.state === 'in-progress' && t.expires && at > new Date(t.expires)) { reset(t, cfg, at, `claim by ${t.agent} expired`); touched.push(id); }
    else if (t.state === 'merge-queue' && t.ciSince && minutes(t.ciSince, at) > cfg.ci.maxWaitMinutes) { reset(t, cfg, at, `CI waited over ${cfg.ci.maxWaitMinutes} min`); touched.push(id); }
  }
  return touched;
}

/** Which automerge tier a finished change fits, or null. Every criterion a tier names must hold. */
export function tierFor(cfg, { author, files, qa, ci }) {
  for (const t of cfg.automerge.tiers) {
    if (t.qa && qa !== t.qa) continue;
    if (t.ci && ci !== t.ci) continue;
    if (t.maxFiles !== undefined && !(Number.isFinite(files) && files <= t.maxFiles)) continue;
    if (t.authors === 'team' && !cfg.team.includes(author)) continue;
    if (Array.isArray(t.authors) && !t.authors.includes(author)) continue;
    return t.name;
  }
  return null;
}

export function run(argv, { store: storeFile, config } = {}) {
  const args = [...argv];
  const opt = (k) => { const i = args.indexOf(k); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
  const file = resolve(opt('--store') ?? storeFile ?? 'log/claims.json');
  const cfgFile = opt('--config') ?? config;
  const agent = opt('--agent');
  const author = opt('--author');
  const by = opt('--by');
  const why = opt('--why');
  const files = opt('--files');
  const qa = opt('--qa');
  const ci = opt('--ci');
  const [cmd, id, to] = args;
  let cfg;
  try { cfg = loadConfig(cfgFile); } catch (e) { return [2, { error: e.message }]; }
  const at = now();
  const needId = ['claim', 'move', 'release', 'merge-check', 'reopen'];
  if (!cmd || (needId.includes(cmd) && !id)) return [2, { error: 'usage: see the header of tools/claim.mjs' }];

  return withStore(file, (store) => {
    const swept = sweepStore(store, cfg, at);
    let changed = swept.length > 0;
    const t = id ? store.tickets[id] : undefined;
    const done = (code, out, ch = changed) => [[code, out], ch];

    if (cmd === 'show') return done(0, id ? (t ? view(id, t, cfg, { history: t.history }) : { error: `${id}: unknown ticket` }) : Object.entries(store.tickets).map(([k, v]) => view(k, v, cfg)));
    if (cmd === 'sweep') return done(0, { swept: swept.map((k) => view(k, store.tickets[k], cfg)) });

    if (cmd === 'claim') {
      if (!agent || !author) return done(2, { error: 'claim needs --agent and --author' });
      const cur = t ?? (store.tickets[id] = { state: 'ready', author, attempts: [], history: [] });
      if (!t) changed = true;
      if (!cfg.team.includes(cur.author ?? author)) {
        if (cur.state !== 'needs-human') { record(cur, 'needs-human', at, { why: `author ${cur.author ?? author} is outside the team; a person triages it` }); changed = true; }
        return done(4, view(id, cur, cfg, { error: `author ${cur.author ?? author} is outside the team: not claimed` }));
      }
      if (cur.state === 'in-progress') return done(4, view(id, cur, cfg, { error: cur.agent === agent ? 'you already hold it' : `held by ${cur.agent} until ${cur.expires}` }));
      if (!['ready', 'claim-reset'].includes(cur.state)) return done(4, view(id, cur, cfg, { error: `state ${cur.state} cannot be claimed` }));
      if (recentTries(cur, cfg, at) >= cfg.maxAttempts) { record(cur, 'needs-human', at, { why: `max ${cfg.maxAttempts} tries` }); return done(4, view(id, cur, cfg, { error: 'tries used up: needs a person' }), true); }
      cur.attempts = [...(cur.attempts ?? []), at.toISOString()];
      cur.agent = agent;
      cur.expires = new Date(at.getTime() + cfg.claimTtlMinutes * 60000).toISOString();
      record(cur, 'in-progress', at, { agent });
      return done(0, view(id, cur, cfg, { expires: cur.expires }), true);
    }

    if (!t) return done(2, { error: `${id}: unknown ticket` });

    if (cmd === 'reopen') {
      if (t.state !== 'needs-human') return done(4, view(id, t, cfg, { error: 'only needs-human is reopened' }));
      if (!by) return done(2, { error: 'reopen needs --by <person>' });
      t.attempts = [];
      record(t, 'ready', at, { by });
      return done(0, view(id, t, cfg), true);
    }

    if (cmd === 'release') {
      if (t.state !== 'in-progress' || t.agent !== agent) return done(4, view(id, t, cfg, { error: 'you do not hold this ticket' }));
      reset(t, cfg, at, why ?? `released by ${agent}`);
      return done(0, view(id, t, cfg), true);
    }

    if (cmd === 'move') {
      if (!STATES.includes(to)) return done(2, { error: `unknown state ${to}` });
      if (!(MOVES[t.state] ?? []).includes(to)) return done(4, view(id, t, cfg, { error: `${t.state} → ${to} is not a step` }));
      if (t.state === 'in-progress' && t.agent !== agent) return done(4, view(id, t, cfg, { error: 'you do not hold this ticket' }));
      if (t.state === 'qa' && to === 'merge-queue' && (!by || by === t.lastAgent)) return done(4, view(id, t, cfg, { error: 'QA approval needs --by, someone other than the agent that did the work' }));
      if (to === 'claim-reset') { reset(t, cfg, at, why ?? `${t.state} said no`); return done(0, view(id, t, cfg), true); }
      if (to === 'qa') { t.lastAgent = t.agent; delete t.agent; delete t.expires; }
      if (to === 'merge-queue') t.ciSince = at.toISOString();
      if (to === 'done') delete t.ciSince;
      record(t, to, at, by ? { by } : agent ? { agent } : {});
      return done(0, view(id, t, cfg), true);
    }

    if (cmd === 'merge-check') {
      if (t.state !== 'merge-queue') return done(4, view(id, t, cfg, { error: `state ${t.state} is not in the merge queue` }));
      if (!['approved', 'pending', 'rejected'].includes(qa) || !['green', 'red', 'pending'].includes(ci) || !/^\d+$/.test(files ?? '')) return done(2, { error: 'merge-check needs --files <n> --qa approved|pending|rejected --ci green|red|pending' });
      if (ci === 'red' || qa === 'rejected') { reset(t, cfg, at, ci === 'red' ? 'CI red' : 'QA rejected'); return done(6, view(id, t, cfg, { merge: 'reset' }), true); }
      if (ci === 'pending') return done(5, view(id, t, cfg, { merge: 'wait', waited: Math.round(minutes(t.ciSince, at)), maxWaitMinutes: cfg.ci.maxWaitMinutes }));
      const tier = tierFor(cfg, { author: t.author, files: Number(files), qa, ci });
      return done(tier ? 0 : 3, view(id, t, cfg, tier ? { merge: 'alone', tier } : { merge: 'ask', why: 'no automerge tier fits; a person merges' }));
    }

    return done(2, { error: `unknown command ${cmd}` });
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let code, out;
  try { [code, out] = run(process.argv.slice(2)); } catch (e) { [code, out] = [2, { error: e.message }]; }
  console.log(JSON.stringify(out));
  process.exit(code);
}
