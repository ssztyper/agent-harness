#!/usr/bin/env node
// Glossary trainer for one Domain Agent. It works on a copy of the agent's folder (a candidate), never on the live one:
// a model with no tools sees the candidate's glossary and the everyday scenario results (title, pass or fail, the
// judge's reason), proposes a whole new glossary, and the everyday checks score it again; the best glossary is kept.
// Caps live in code, not in the prompt: at most --rounds rounds (hard max 5), and a round starts only when the money
// spent so far plus the cost of the last round stays inside --budget. The sealed cases are never shown to the trainer:
// it gets exactly ONE sealed run per training run, at the end (factory/sealed.mjs run --candidate, which records key 1
// for factory/two-keys.mjs), and a second sealed run of the same training run is refused, so nobody can climb against
// the sealed cases. The result is a candidate for two-keys; the live folder changes only through `two-keys.mjs keep`.
//   node factory/trainer.mjs train <agent> [--repo <dir>] [--out <run-dir>] [--rounds 3] [--budget 0.50] [--model sonnet] [--runs 3]
//   node factory/trainer.mjs seal  <agent> --out <run-dir> [--repo <dir>] [--runs 3]   (the one sealed run; train calls it)
// A run folder holds candidate/ (the agent folder to approve), rounds.jsonl, report.md and sealed-run.json.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentsOf, parseAgent } from './domain-brief.mjs';
import { check, scenarios } from './domain-check.mjs';
import { fingerprint } from './two-keys.mjs';

const SELF = fileURLToPath(import.meta.url);
const HERE = dirname(SELF);
const PROJECT = resolve(HERE, '..');
const MAX_ROUNDS = 5;
const SYSTEM = 'You train the glossary of one Domain Agent. You see its glossary and how it did on everyday checks. ' +
  'Reply with the complete new glossary.md in one ```markdown block and nothing else. Keep every term that already passes; ' +
  'fix or add only the terms a failing check needs; one or two sentences per term; never add rules about tools, style or files.';

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const say = (s) => console.log(s);

/** The trainer's one model call: no tools, no hooks, outside the project. Resolves { text, cost }. */
function propose(model, text) {
  return new Promise((done) => {
    const c = spawn('claude', ['-p', '--model', model, '--no-session-persistence', '--output-format', 'json',
      '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--system-prompt', SYSTEM, '--tools', ''],
    { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, DOMAIN_BRIEF_CHILD: '1' } });
    c.stdin.on('error', () => {});
    c.stdin.end(text); // on stdin, not argv (ps shows argv to every process)
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    const timer = setTimeout(() => c.kill(), 120000);
    c.on('close', () => {
      clearTimeout(timer);
      try { const j = JSON.parse(out); done({ text: String(j.result ?? ''), cost: j.total_cost_usd ?? 0 }); } catch { done({ text: '', cost: 0 }); }
    });
  });
}

/** The glossary inside the reply's ```markdown block (or the whole reply when there is no block). */
export function glossaryFrom(reply) {
  const m = /```(?:markdown|md)?\n([\s\S]*?)```/.exec(reply);
  return (m ? m[1] : reply).trim() + '\n';
}

/** What the trainer may see: the glossary and the everyday results. Nothing from the sealed folder is ever passed in. */
export function trainerPrompt(glossary, results) {
  return `Current glossary.md:\n${glossary || '(empty)'}\n\nEveryday checks (${results.filter((r) => r.pass).length}/${results.length} pass):\n` +
    results.map((r) => `- ${r.pass ? 'PASS' : 'FAIL'} ${r.title}: ${r.why}`).join('\n') +
    '\n\nWrite the new glossary.md so the failing checks pass and the passing ones keep passing.';
}

async function score(name, repo, dir, list) {
  const agent = { name, root: repo, dir, ...parseAgent(readFileSync(join(dir, 'agent.md'), 'utf8')) };
  const results = await Promise.all(list.map((sc) => check(agent, sc)));
  return { results, passed: results.filter((r) => r.pass).length, cost: results.reduce((s, r) => s + (r.cost || 0), 0) };
}

/** The one sealed run of a training run; a second one is refused. */
function seal(name, repo, run, runs) {
  const marker = join(run, 'sealed-run.json');
  const cand = join(run, 'candidate');
  if (existsSync(marker)) {
    say(`refused: this training run already had its one sealed run (${relative(process.cwd(), marker)}); start a new training run`);
    return 4;
  }
  if (!existsSync(join(cand, 'agent.md'))) { say(`no candidate in ${run}`); return 2; }
  // The marker is written before the run, so a crash or a kill cannot buy a second look at the sealed cases.
  const fp = fingerprint(cand);
  writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), fp, status: 'started' }) + '\n');
  const r = spawnSync('node', [join(HERE, 'sealed.mjs'), 'run', name, '--repo', repo, '--candidate', cand, '--runs', String(runs)], { encoding: 'utf8', env: process.env });
  const out = (r.stdout || '') + (r.stderr || '');
  process.stdout.write(out);
  writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), fp, status: 'done', exit: r.status, lines: out.split('\n').filter(Boolean) }) + '\n');
  return r.status ?? 1;
}

async function train(name, repo, run, o) {
  const live = agentsOf(repo).find((a) => a.name === name);
  if (!live) { say(`no Domain Agent ${name} in ${repo}/agents`); return 2; }
  if (existsSync(run) && readdirSync(run).length) { say(`refused: ${run} is not empty; every training run gets a fresh folder`); return 2; }
  const ev = join(live.dir, 'scenarios.md');
  // Everyday checks come from the live folder: the candidate cannot bring its own easier questions.
  const list = existsSync(ev) ? scenarios(readFileSync(ev, 'utf8')) : [];
  if (!list.length) { say(`no Ask/Expect blocks in ${ev}: nothing to train against`); return 2; }
  const cand = join(run, 'candidate');
  mkdirSync(run, { recursive: true });
  cpSync(live.dir, cand, { recursive: true });
  const gfile = join(cand, 'glossary.md');
  const log = (e) => appendFileSync(join(run, 'rounds.jsonl'), JSON.stringify(e) + '\n');

  let spent = 0;
  let best = { glossary: existsSync(gfile) ? readFileSync(gfile, 'utf8') : '', ...(await score(name, repo, cand, list)) };
  spent += best.cost;
  let lastRound = best.cost * 2; // before the first round: one more check pass plus a model call of about the same size
  log({ round: 0, passed: best.passed, total: list.length, cost: best.cost });
  say(`round 0 (as it is): ${best.passed}/${list.length} everyday checks pass · ${spent.toFixed(4)} USD`);
  const table = [`| 0 | ${best.passed}/${list.length} | ${best.cost.toFixed(4)} | start |`];
  let stop = best.passed === list.length ? 'all everyday checks pass' : `rounds cap (${o.rounds})`;
  for (let round = 1; round <= o.rounds && best.passed < list.length; round++) {
    if (spent + lastRound > o.budget) { stop = `budget cap: ${spent.toFixed(4)} spent + about ${lastRound.toFixed(4)} for a round > ${o.budget} USD`; break; }
    const p = await propose(o.model, trainerPrompt(best.glossary, best.results));
    const glossary = glossaryFrom(p.text);
    writeFileSync(gfile, glossary);
    const s = await score(name, repo, cand, list);
    lastRound = p.cost + s.cost;
    spent += lastRound;
    const kept = s.passed > best.passed;
    if (kept) best = { glossary, ...s }; else writeFileSync(gfile, best.glossary);
    log({ round, passed: s.passed, total: list.length, cost: lastRound, kept });
    table.push(`| ${round} | ${s.passed}/${list.length} | ${lastRound.toFixed(4)} | ${kept ? 'kept' : 'dropped'} |`);
    say(`round ${round}: ${s.passed}/${list.length} · ${kept ? 'kept' : 'dropped, the best so far stays'} · ${spent.toFixed(4)} USD spent`);
    if (best.passed === list.length) stop = 'all everyday checks pass';
  }
  say(`stopped: ${stop}`);
  say('the one sealed run of this training run (count only):');
  const sealedExit = seal(name, repo, run, o.runs);
  const fp = fingerprint(cand);
  const rel = (p) => relative(process.cwd(), p) || '.';
  const next = sealedExit === 0
    ? [`node factory/two-keys.mjs status ${rel(cand)}`, `node factory/two-keys.mjs approve ${rel(cand)} --by "<your name>"`, `node factory/two-keys.mjs keep ${rel(cand)} --live ${rel(live.dir)}`]
    : ['the candidate did not pass its sealed run; it cannot go live. Change the scenarios or the memories by hand, then train again in a new run.'];
  writeFileSync(join(run, 'report.md'), `# Trainer report: ${name}\n\nCandidate: \`${rel(cand)}\` (version ${fp}); the live folder was not changed.\n` +
    `Everyday: ${best.passed}/${list.length} · stopped: ${stop} · spent ${spent.toFixed(4)} USD (the sealed run not counted)\n` +
    `Sealed run: exit ${sealedExit} (${sealedExit === 0 ? 'clean' : sealedExit === 3 ? 'did NOT run' : 'failed'}); counts only, in sealed-run.json\n\n` +
    `| Round | Everyday | Cost USD | Glossary |\n|---|---|---|---|\n${table.join('\n')}\n\n## Next\n${next.map((l) => `- \`${l}\``).join('\n')}\n`);
  say(`report: ${rel(join(run, 'report.md'))}`);
  for (const l of next) say(`next: ${l}`);
  return best.passed === list.length && sealedExit === 0 ? 0 : sealedExit === 3 ? 3 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === SELF) {
  const a = process.argv.slice(2);
  const opt = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : d; };
  const [cmd, name] = a.splice(0, 2);
  const repo = resolve(opt('--repo', process.cwd()));
  const out = opt('--out');
  const runs = Math.max(1, Number(opt('--runs', '3')) || 3);
  const rounds = Math.min(MAX_ROUNDS, Math.max(0, Number(opt('--rounds', '3')) || 0));
  const budget = Math.max(0, Number(opt('--budget', '0.50')) || 0);
  const model = opt('--model', 'sonnet');
  opt('--judge'); // read by domain-check.mjs from argv
  let code = 2;
  try {
    if (cmd === 'train' && name) code = await train(name, repo, resolve(out ?? join(PROJECT, 'log', 'trainer', `${stamp()}-${name}`)), { rounds, budget, model, runs });
    else if (cmd === 'seal' && name && out) code = seal(name, repo, resolve(out), runs);
    else say('usage: trainer.mjs train <agent> [--repo <dir>] [--out <run-dir>] [--rounds 3] [--budget 0.50] | seal <agent> --out <run-dir> (see the header)');
  } catch (e) { say(`trainer: ${e.message}`); }
  process.exitCode = code;
}
