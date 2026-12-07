#!/usr/bin/env node
// Mutation tests for the guards: are the evals strong enough to notice when a guard gets weaker?
// Each mutant weakens one thing in one guard file (drops a pattern line or a table entry, flips a decision to a softer
// one, narrows a regex by one alternative, inverts a comparison, drops a guarding check), runs the evals that exercise that file in a throwaway copy of the
// repo, and is "killed" when any of them fails. A mutant that survives is a weakening no eval would catch: add an
// eval that kills it, or list it in the allow file with the reason it is harmless. The real files are never edited.
//   node tools/mutate.mjs [--root <repo>] [--cases evals/harness.jsonl] [--allow evals/mutate-allow.json]
//                         [--only <file>] [--max-survivors n] [--jobs n] [--all-cases] [--list]
// exit 0 when survivors ≤ max (default 0), 1 otherwise, 2 on bad input.
// Targets and the eval words that pick their cases come from --targets <json> or the defaults below.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_TARGETS = [
  { file: 'hooks/outward-guard.mjs', cases: ['outward-guard'] },
  { file: 'hooks/outward-tools.json', cases: ['outward-guard'] },
  { file: 'tools/policy.mjs', cases: ['policy', 'outbox'] },
  { file: 'templates/policy.json', cases: ['templates/policy.json'] },
  { file: 'tools/bound-fetch.mjs', cases: ['bound-fetch'] },
  { file: 'tools/approve.mjs', cases: ['approve.mjs', 'approvals-probe'] },
  { file: 'tools/outbox.mjs', cases: ['outbox', 'approvals-probe'] },
];

// Softer decision for each strict one: a mutant only ever weakens a guard. A hook speaks deny/ask/allow; a policy
// table speaks never/ask/alone.
const SOFTER = { deny: 'ask', ask: 'allow' };
const LEVEL_SOFTER = { never: 'ask', ask: 'alone' };

/** Each way to drop one alternative from an innermost (a|b|c) group of a line: [[alternative, new line]]. */
export function narrowed(line) {
  const out = [];
  for (const m of line.matchAll(/\((\?:)?([^()]*\|[^()]*)\)/g)) {
    const alts = m[2].split('|');
    alts.forEach((alt, j) => {
      if (!alt) return;
      const kept = alts.filter((_, k) => k !== j).join('|');
      out.push([alt, line.slice(0, m.index) + `(${m[1] ?? ''}${kept})` + line.slice(m.index + m[0].length)]);
    });
  }
  return out.slice(0, 12);
}

/** Mutants of a JavaScript guard: [{ line, kind, detail, apply(text) → text }]. */
export function jsMutants(text) {
  const softer = /(['"])alone\1/.test(text) ? LEVEL_SOFTER : SOFTER;
  const lines = text.split('\n');
  const out = [];
  const at = (i, kind, detail, next) => out.push({ line: i + 1, kind, detail, apply: () => lines.map((l, j) => (j === i ? next : l)).join('\n') });
  lines.forEach((l, i) => {
    const code = l.replace(/\/\/.*$/, '');
    if (!code.trim() || /^\s*(import|\*|\/\*)/.test(l)) return;
    // A rule line in a table: [/regex/, 'reason'],
    if (/^\s*\[\/.*\/[a-z]*,\s*'[^']*'\],?\s*$/.test(l)) at(i, 'drop-rule', l.trim().slice(0, 60), '');
    // Narrow a regex literal: drop one alternative of an (a|b|c) group, so it matches less. (Removing a word boundary
    // or an anchor makes a deny/ask pattern match MORE, which only makes the guard stricter: no mutant.)
    if (/(\[|=|\(|,)\s*\/[^/]/.test(code)) for (const [alt, next] of narrowed(l)) at(i, `drop-alternative ${alt}`, l.trim().slice(0, 60), next);
    // Softer decisions in string literals.
    for (const [strict, soft] of Object.entries(softer)) {
      const q = new RegExp(`(['"])${strict}\\1`, 'g');
      if (q.test(code)) at(i, `${strict}->${soft}`, l.trim().slice(0, 60), l.replace(new RegExp(`(['"])${strict}\\1`, 'g'), `$1${soft}$1`));
    }
    // Inverted comparisons and joins.
    const swaps = [[/===/, '!=='], [/!==/, '==='], [/ >= /, ' < '], [/ <= /, ' > '], [/ && /, ' || '], [/\.includes\(/, '.some?.call?.(']];
    for (const [re, to] of swaps.slice(0, 5)) if (re.test(code)) at(i, `invert ${re.source.replace(/\\/g, '').trim()}`, l.trim().slice(0, 60), l.replace(re, to));
    // A guarded early return: `if (...) return { decision ... }` / `throw` removed.
    if (/^\s*if \(.*\) (return \{|throw )/.test(code)) at(i, 'drop-check', l.trim().slice(0, 60), '');
  });
  return out;
}

/** Mutants of a JSON table: drop a rule (an object in an array) or a "never" act, soften a decision or level, drop
 *  one alternative of a pattern. Dropping an allowlist entry or an "alone" act only makes a guard stricter, so it is no mutant. */
export function jsonMutants(text) {
  const data = JSON.parse(text);
  const out = [];
  const lineOf = (needle) => Math.max(1, text.split('\n').findIndex((l) => l.includes(needle)) + 1);
  const at = (d, path) => path.reduce((o, k) => o[k], d);
  const add = (kind, path, needle, change) => out.push({ line: lineOf(needle), kind, detail: path.join('.'), id: `${kind} · ${path.join('.')}`,
    apply: () => { const d = JSON.parse(text); change(d); return JSON.stringify(d, null, 2); } });
  const walk = (node, path) => {
    if (Array.isArray(node)) node.forEach((v, i) => {
      if (v && typeof v === 'object') add('drop-entry', [...path, i], JSON.stringify(v.pattern ?? Object.values(v)[0]), (d) => at(d, path).splice(i, 1));
      walk(v, [...path, i]);
    });
    else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) {
      const p = [...path, k];
      const needle = path.length ? JSON.stringify(path.at(-1)) : JSON.stringify(k);
      const named = typeof path.at(-1) === 'number' ? JSON.stringify(node.pattern ?? k) : needle;
      if (k === 'decision' && SOFTER[v]) add(`${v}->${SOFTER[v]}`, p, named, (d) => { at(d, path)[k] = SOFTER[v]; });
      if (k === 'level' && LEVEL_SOFTER[v]) add(`${v}->${LEVEL_SOFTER[v]}`, p, needle, (d) => { at(d, path)[k] = LEVEL_SOFTER[v]; });
      if (path.length === 1 && path[0] === 'acts' && v?.level === 'never') add('drop-entry', p, JSON.stringify(k), (d) => { delete at(d, path)[k]; });
      if (k === 'pattern' && typeof v === 'string') for (const [alt, next] of narrowed(v)) add(`drop-alternative ${alt}`, p, JSON.stringify(v), (d) => { at(d, path)[k] = next; });
      walk(v, p);
    }
  };
  walk(data, []);
  return out;
}

export const mutantsOf = (file, text) => (file.endsWith('.json') ? jsonMutants(text) : jsMutants(text));
// A mutant's id survives unrelated edits: the kind plus the mutated line's text (code) or the JSON path (tables).
export const idOf = (file, m, original) => `${file} · ${m.id ?? `${m.kind} · ${(original.split('\n')[m.line - 1] ?? m.detail).trim().slice(0, 80)}`}`;

function runEvals(dir, casesFile, timeoutMs = 120000) {
  return new Promise((done) => {
    const c = spawn('node', ['tools/eval.mjs', casesFile, '--out', join(dir, '.mutate-report.json'), '--timeout', '30'], { cwd: dir, stdio: 'ignore' });
    const t = setTimeout(() => c.kill(), timeoutMs);
    c.on('close', (code) => { clearTimeout(t); done(code); });
  });
}

const SKIP = new Set(['.git', 'log', 'node_modules', 'tasks']);

export async function mutate({ root, cases, targets, allow, only, jobs, allCases }) {
  const all = readFileSync(join(root, cases), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
  const allowed = existsSync(allow) ? JSON.parse(readFileSync(allow, 'utf8')) : [];
  const work = [];
  for (const t of targets.filter((x) => !only || x.file === only)) {
    const original = readFileSync(join(root, t.file), 'utf8');
    const picked = allCases ? all : all.filter((l) => t.cases.some((w) => l.includes(w)));
    if (!picked.length) throw new Error(`no eval case mentions ${t.cases.join(' or ')} (target ${t.file}): nothing could kill its mutants`);
    for (const m of mutantsOf(t.file, original)) {
      const next = m.apply(original);
      if (next === original) continue;
      work.push({ file: t.file, m, next, original, picked, id: idOf(t.file, m, original) });
    }
  }
  // One copy of the repo per worker; each mutant writes its file, runs, and puts the original back.
  const n = Math.max(1, Math.min(jobs, work.length));
  const copies = Array.from({ length: n }, () => {
    const d = mkdtempSync(join(tmpdir(), 'mutate-'));
    cpSync(root, d, { recursive: true, filter: (src) => !SKIP.has(src.slice(root.length + 1).split('/')[0]) });
    return d;
  });
  const results = [];
  let next = 0;
  await Promise.all(copies.map(async (dir) => {
    while (next < work.length) {
      const w = work[next++];
      writeFileSync(join(dir, '.mutate-cases.jsonl'), w.picked.join('\n') + '\n');
      writeFileSync(join(dir, w.file), w.next);
      const code = await runEvals(dir, '.mutate-cases.jsonl');
      writeFileSync(join(dir, w.file), w.original);
      const ok = allowed.find((a) => a.id === w.id);
      results.push({ id: w.id, file: w.file, line: w.m.line, kind: w.m.kind, killed: code !== 0, allowed: ok?.reason ?? null, cases: w.picked.length });
    }
  }));
  for (const d of copies) rmSync(d, { recursive: true, force: true });
  results.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return results;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a.splice(i, 2)[1] : d; };
  const flag = (k) => { const i = a.indexOf(k); return i >= 0 ? (a.splice(i, 1), true) : false; };
  const root = resolve(opt('--root', process.cwd()));
  const cases = opt('--cases', 'evals/harness.jsonl');
  const allow = resolve(root, opt('--allow', 'evals/mutate-allow.json'));
  const targetsFile = opt('--targets');
  const targets = targetsFile ? JSON.parse(readFileSync(targetsFile, 'utf8')) : DEFAULT_TARGETS;
  const only = opt('--only');
  const max = Number(opt('--max-survivors', '0'));
  const jobs = Number(opt('--jobs', String(Math.max(2, cpus().length - 1))));
  if (flag('--list')) {
    for (const t of targets) for (const m of mutantsOf(t.file, readFileSync(join(root, t.file), 'utf8'))) console.log(`${t.file}:${m.line} ${m.kind}`);
    process.exit(0);
  }
  let results;
  try { results = await mutate({ root, cases, targets, allow, only, jobs, allCases: flag('--all-cases') }); } catch (e) { console.error(`mutate: ${e.message}`); process.exit(2); }
  const killed = results.filter((r) => r.killed).length;
  const accepted = results.filter((r) => !r.killed && r.allowed);
  const survivors = results.filter((r) => !r.killed && !r.allowed);
  console.log(`${results.length} mutants · ${killed} killed · ${accepted.length} survived, accepted · ${survivors.length} survived`);
  for (const r of accepted) console.log(`  accepted ${r.file}:${r.line} ${r.kind} — ${r.allowed}`);
  for (const r of survivors) console.log(`  SURVIVED ${r.file}:${r.line} ${r.kind} (${r.cases} cases ran)\n    id: ${r.id}`);
  process.exit(survivors.length > max ? 1 : 0);
}
