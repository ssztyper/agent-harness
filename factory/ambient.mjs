#!/usr/bin/env node
// Ambient jobs: a fixed path that an event starts while nobody watches. Code fetches the input, ONE narrow model step
// writes the result, code checks its shape, and the report goes out through the job's registered hooks
// (factory/events.mjs: approval, alert or run), never through notification text written by a model. A run is keyed by
// the event's id and content: a repeat does nothing, a `change` is a conflict for a person (a hook on kind "change"),
// never a rerun. Every run appends one line to log/ambient.jsonl with who started it ("event" or "hand"), so a run
// nobody started is visible afterwards. A daily spend cap per job lives in code, not in the prompt.
//   jobs/<job>/pipeline.json  { fetch, prompt, model, output, check: { sections, minWords, maxWords, links }, skipIf?, budgetUsd? }
//   node factory/ambient.mjs init <job> --from templates/ambient/<name> [--yes]
//                                                                           copy a job (never overwrites); prints the hooks and
//                                                                           the fetch command it installs, and needs --yes for a
//                                                                           folder outside templates/ambient or any hook that runs code
//   node factory/ambient.mjs run <job> [--id <id> --payload '<json>']       the job (EVENT_JSON from events.mjs watch, or by hand)
//   node factory/ambient.mjs install-hook --repo <dir> --job <job>          post-commit: one event per commit, job in the background
//   node factory/ambient.mjs on-commit --repo <dir> --job <job>             what the hook runs (emit + watch once)
//   node factory/ambient.mjs log [job]                                      the run lines
// Other triggers: a cron line that runs `events.mjs emit <source> <type> <id>` and then `events.mjs watch <source> --once
// --job "node factory/ambient.mjs run <job>"` (see schedules/ambient.cron.example).
// A job name is letters, digits, _ and - only (it becomes a folder and a word in a hook script). The prompt and the
// fetched input reach the model on stdin, never in argv, where any process on the machine could read them (ps).
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emit, fireHooks, hashOf, JOB_NAME, watchOnce } from './events.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = process.env.EVENTS_ROOT || resolve(dirname(SELF), '..');
const LOG = join(ROOT, 'log', 'ambient.jsonl');
const MAX_INPUT = 20000;

/** One shell word: single quotes, so $(...) and backquotes in a path stay text. */
const shq = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
const badJob = (job) => (JOB_NAME.test(job ?? '') ? '' : `job name ${JSON.stringify(job)}: letters, digits, _ and - only`);

const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const words = (s) => (s.match(/\S+/g) ?? []).length;

/** Shape check in code: required "## " sections, word range, and every Markdown link target exists or is http(s). */
export function checkShape(text, check = {}, base = ROOT) {
  const problems = [];
  const heads = [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1].toLowerCase());
  for (const s of check.sections ?? []) if (!heads.includes(s.toLowerCase())) problems.push(`missing section "## ${s}"`);
  const n = words(text);
  if (check.minWords && n < check.minWords) problems.push(`${n} words, fewer than ${check.minWords}`);
  if (check.maxWords && n > check.maxWords) problems.push(`${n} words, more than ${check.maxWords}`);
  if (check.links) {
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:\/\//.test(target)) continue;
      const path = target.split('#')[0];
      if (!path || !existsSync(isAbsolute(path) ? path : join(base, path))) problems.push(`link to a missing file: ${target}`);
    }
  }
  return { ok: problems.length === 0, words: n, problems };
}

/** The one model step: no tools, no hooks, no MCP servers. A fake `claude` earlier on PATH stands in for it in tests. */
function model(name, prompt) {
  const r = spawnSync('claude', ['-p', '--model', name, '--no-session-persistence', '--output-format', 'json', '--tools', '',
    '--settings', '{"disableAllHooks":true}', '--strict-mcp-config'],
  { encoding: 'utf8', cwd: tmpdir(), timeout: 180000, input: prompt, env: { ...process.env, DOMAIN_BRIEF_CHILD: '1' } });
  try { const j = JSON.parse(r.stdout); return { text: String(j.result ?? '').trim(), cost: Number(j.total_cost_usd ?? 0), error: j.is_error ? String(j.result).slice(0, 200) : '' }; }
  catch { return { text: '', cost: 0, error: (r.stderr || r.stdout || 'no output').trim().split('\n')[0].slice(0, 200) }; }
}

const spentToday = (job) => lines(LOG).filter((l) => l.job === job && l.at.slice(0, 10) === new Date().toISOString().slice(0, 10))
  .reduce((s, l) => s + (l.cost || 0), 0);

/** Report through the hooks registry: an ambient.<result> event that the job's hooks match. */
function report(job, ev, result, extra) {
  const r = emit('ambient', `ambient.${result}`, `${job}:${ev.source}:${ev.id}:${ev.hash}`, { job, event: ev.id, ...extra });
  return fireHooks(r);
}

export function run(job, ev, startedBy) {
  if (badJob(job)) { console.log(badJob(job)); return 2; }
  const dir = join(ROOT, 'jobs', job);
  const pf = join(dir, 'pipeline.json');
  if (!existsSync(pf)) { console.log(`no ${pf}`); return 2; }
  const p = JSON.parse(readFileSync(pf, 'utf8'));
  // Identity and content decide: a repeat is no work, a change is a person's call (its hook fires from the watcher).
  if (ev.kind && ev.kind !== 'new') { console.log(`${job}: ${ev.kind} event ${ev.id}; nothing to run`); return 0; }
  if (lines(LOG).some((l) => l.job === job && l.event === ev.id && l.hash === ev.hash && ['done', 'failed', 'nothing'].includes(l.result))) {
    console.log(`${job}: event ${ev.id} already ran; nothing to do`); return 0;
  }
  const line = { at: new Date().toISOString(), job, event: ev.id, hash: ev.hash, source: ev.source, started_by: startedBy, result: '', check: null, cost: 0 };
  const done = (code) => {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, JSON.stringify(line) + '\n');
    console.log(JSON.stringify(line));
    return code;
  };
  if (p.budgetUsd != null && spentToday(job) >= p.budgetUsd) {
    line.result = 'over-budget';
    report(job, ev, 'failed', { why: `daily budget ${p.budgetUsd} USD used up` });
    return done(0);
  }
  const repo = ev.payload?.repo && existsSync(ev.payload.repo) ? ev.payload.repo : ROOT;
  const env = { ...process.env, EVENT_JSON: JSON.stringify(ev), EVENT_ID: ev.id, EVENT_REPO: repo, JOB_DIR: dir };
  const f = spawnSync('bash', ['-c', p.fetch], { encoding: 'utf8', cwd: repo, env, timeout: 120000 });
  if (f.status !== 0) { line.result = 'fetch-failed'; line.error = (f.stderr || '').trim().split('\n')[0]?.slice(0, 200); return done(1); } // retried by the watcher
  const input = f.stdout.slice(0, MAX_INPUT);
  if (p.skipIf && new RegExp(p.skipIf, 'm').test(input)) { line.result = 'nothing'; return done(0); }
  const promptFile = join(dir, p.prompt ?? '');
  const prompt = p.prompt && existsSync(promptFile) ? readFileSync(promptFile, 'utf8') : String(p.prompt ?? '');
  const m = model(p.model ?? 'haiku', `${prompt.trim()}\n\n# Input\n\n${input}`);
  line.cost = m.cost;
  if (!m.text) { line.result = 'model-failed'; line.error = m.error; return done(1); } // retried by the watcher
  const out = join(ROOT, (p.output ?? `log/ambient/${job}/{id}.md`).replaceAll('{id}', ev.id.replace(/[^\w.-]/g, '_')));
  mkdirSync(dirname(out), { recursive: true });
  line.check = checkShape(m.text, p.check, repo);
  if (!line.check.ok) {
    // A wrong shape is never kept as the result; it stays beside it for a person to read.
    const rejected = out.replace(/(\.md)?$/, '.rejected.md');
    writeFileSync(rejected, m.text);
    rmSync(out, { force: true });
    line.result = 'failed'; line.output = rejected;
    report(job, ev, 'failed', { output: rejected, problems: line.check.problems });
    return done(0);
  }
  writeFileSync(out, m.text.endsWith('\n') ? m.text : `${m.text}\n`);
  line.result = 'done'; line.output = out;
  report(job, ev, 'done', { output: out, words: line.check.words });
  return done(0);
}

/** What a job folder would install: its hooks (one line each) and its fetch command; which of them run code. */
function review(src) {
  let hooks = [];
  try { hooks = JSON.parse(readFileSync(join(src, 'hooks.json'), 'utf8')); } catch { /* no hooks.json: none */ }
  if (!Array.isArray(hooks)) hooks = [];
  let fetch = '';
  try { fetch = String(JSON.parse(readFileSync(join(src, 'pipeline.json'), 'utf8')).fetch ?? ''); } catch { /* checked by the caller */ }
  const code = hooks.filter((h) => h?.response?.kind === 'run' || (h?.response?.kind === 'approval' && h.response.check));
  return { hooks, fetch, code };
}

function init(job, from, yes = false) {
  if (badJob(job)) { console.log(badJob(job)); return 2; }
  const dst = join(ROOT, 'jobs', job);
  const src = resolve(from);
  if (!existsSync(join(src, 'pipeline.json'))) { console.log(`no pipeline.json in ${src}`); return 2; }
  if (existsSync(join(dst, 'pipeline.json'))) { console.log(`jobs/${job} exists; left as it is`); return 0; }
  // A job folder is code that runs on every event: say what it installs, and let a person say yes to code from elsewhere.
  const { hooks, fetch, code } = review(src);
  console.log(`jobs/${job} from ${src} installs:`);
  console.log(`  fetch: ${fetch || '(none)'}`);
  for (const h of hooks) console.log(`  hook ${h?.id}: on ${JSON.stringify(h?.trigger ?? {})} → ${h?.response?.kind}${h?.response?.cmd ? ` runs: ${h.response.cmd}` : ''}${h?.response?.check ? ` check: ${h.response.check}` : ''}`);
  const shipped = resolve(ROOT, 'templates', 'ambient');
  const outside = src !== shipped && !src.startsWith(shipped + '/');
  if ((code.length || outside) && !yes) {
    console.log(`not installed: ${code.length ? `${code.length} hook(s) run commands` : 'the folder is not a shipped template'}; read the lines above, then run again with --yes`);
    return 3;
  }
  mkdirSync(dst, { recursive: true });
  cpSync(src, dst, { recursive: true, force: false, errorOnExist: false });
  console.log(`jobs/${job} created from ${from}`);
  return 0;
}

/** One watcher per job at a time: two quick commits start two hooks, and two watchers could both read the old bookmark.
 *  A lock folder with the holder's pid; a holder that died leaves a stale lock, which the next one takes over. */
export function withLock(name, fn, waitMs = 600000) {
  const dir = join(ROOT, 'log', `${name}.lock`);
  mkdirSync(join(ROOT, 'log'), { recursive: true });
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const end = Date.now() + waitMs;
  for (;;) {
    try { mkdirSync(dir); writeFileSync(join(dir, 'pid'), String(process.pid)); break; } catch {
      const pid = Number((() => { try { return readFileSync(join(dir, 'pid'), 'utf8'); } catch { return '0'; } })());
      if (pid && !alive(pid)) { rmSync(dir, { recursive: true, force: true }); continue; }
      if (Date.now() > end) throw new Error(`${name}: another run holds ${dir} for too long`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  try { return fn(); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function onCommit(repo, job) {
  if (badJob(job)) { console.log(badJob(job)); return 2; }
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).stdout.trim();
  const sha = git('rev-parse', 'HEAD');
  const files = git('diff-tree', '--no-commit-id', '--name-only', '-r', '--root', 'HEAD').split('\n').filter(Boolean);
  const ev = emit('git', 'commit.created', sha, { repo, files });
  console.log(`${ev.at} git commit.created ${sha.slice(0, 12)} ${ev.kind}`);
  // The watcher after the lock also picks up an event a parallel hook emitted meanwhile.
  for (const r of withLock(`ambient-${job}`, () => watchOnce('git', `node ${shq(SELF)} run ${job}`))) console.log(JSON.stringify(r));
  return 0;
}

function installHook(repo, job) {
  if (badJob(job)) { console.log(badJob(job)); return 2; }
  if (!existsSync(join(repo, '.git'))) { console.log(`${repo} is not the top of a git repo`); return 2; }
  if (!existsSync(join(ROOT, 'jobs', job, 'pipeline.json'))) {
    const tpl = join(ROOT, 'templates', 'ambient', job);
    if (!existsSync(tpl) || init(job, tpl) !== 0) { console.log(`no jobs/${job}/pipeline.json; run init first`); return 2; }
  }
  const hook = join(repo, '.git', 'hooks', 'post-commit');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh
# Ambient job ${job}: one event per commit; the job runs in the background, so a commit never waits (written by ambient.mjs).
mkdir -p ${shq(join(ROOT, 'log'))}
EVENTS_ROOT=${shq(ROOT)} nohup node ${shq(SELF)} on-commit --repo "$(git rev-parse --show-toplevel)" --job ${job} >> ${shq(join(ROOT, 'log', 'ambient-hook.log'))} 2>&1 &
`);
  chmodSync(hook, 0o755);
  console.log(`post-commit written in ${hook}; runs land in ${LOG}`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === SELF) {
  const a = process.argv.slice(2);
  const opt = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : d; };
  const [cmd] = a.splice(0, 1);
  let code = 2;
  if (cmd === 'run' && a[0] && process.env.EVENT_JSON) code = run(a[0], JSON.parse(process.env.EVENT_JSON), 'event');
  else if (cmd === 'run' && a[0]) {
    const id = opt('--id', new Date().toISOString().slice(0, 10)); const payload = JSON.parse(opt('--payload', '{}'));
    code = run(a[0], { source: 'hand', type: 'hand', id, hash: hashOf('hand', payload), payload, kind: 'new' }, 'hand');
  }
  else if (cmd === 'init' && a[0]) { const yes = a.includes('--yes'); if (yes) a.splice(a.indexOf('--yes'), 1); code = init(a[0], opt('--from', join(ROOT, 'templates', 'ambient', a[0])), yes); }
  else if (cmd === 'install-hook') code = installHook(resolve(opt('--repo', process.cwd())), opt('--job', 'test-gap'));
  else if (cmd === 'on-commit') code = onCommit(resolve(opt('--repo', process.cwd())), opt('--job', 'test-gap'));
  else if (cmd === 'log') { for (const l of lines(LOG).filter((l) => !a[0] || l.job === a[0])) console.log(`${l.at} ${l.job} ${l.event.slice(0, 12)} by ${l.started_by}: ${l.result}${l.check && !l.check.ok ? ` (${l.check.problems.join('; ')})` : ''} ${l.cost.toFixed(4)} USD`); code = 0; }
  else console.log('usage: ambient.mjs init|run|install-hook|on-commit|log (see the header of this file)');
  process.exitCode = code;
}
