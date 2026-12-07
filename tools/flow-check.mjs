#!/usr/bin/env node
// Gates of the task-flow skill, in code: the next stage starts only when this passes for the one before it.
// A model can skip a stage written in prose; it cannot skip a check that a script runs on the files.
//   node tools/flow-check.mjs <task-dir> story      STORY.md says who, what and why
//   node tools/flow-check.mjs <task-dir> spec       SPEC.md has acceptance criteria AC-01.. with unique ids, one sentence each
//   node tools/flow-check.mjs <task-dir> plan       PLAN.md: every AC has a step, every step names existing ACs and Edits globs
//   node tools/flow-check.mjs <task-dir> implement --step N   activate step N: its Edits globs become the edit boundary
//   node tools/flow-check.mjs <task-dir> implement --done     clear the boundary
//   node tools/flow-check.mjs <task-dir> verify     EVIDENCE.md: every AC has a result and the file it cites
// Verdicts: PASS (exit 0); FAIL (exit 1): a check failed or evidence shows a failure; INCOMPLETE (exit 3): evidence is
// missing, which is not a failure and never a pass; exit 2: bad input.
// The boundary goes to <task-dir>/.boundary and the active task to <root>/log/flow-active (root: FLOW_ROOT or the cwd);
// hooks/boundary-guard.mjs reads both and refuses edits outside the step's globs.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const AC_ID = /\bAC-\d{2,}\b/g;
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);

/** Acceptance criteria of SPEC.md: lines "- AC-01: <sentence>" (or "AC-01 <sentence>"). */
export function criteria(spec) {
  return [...spec.matchAll(/^\s*[-*]?\s*(AC-\d{2,})\s*[:.)-]?\s*(.*)$/gm)].map((m) => ({ id: m[1], text: m[2].trim() }));
}

/** Steps of PLAN.md: "## Step N: title" blocks with "ACs:" and "Edits:" lines. */
export function steps(plan) {
  return plan.split(/^## /m).slice(1).filter((b) => /^Step\s+\d+/i.test(b)).map((b) => {
    const [head, ...rest] = b.split('\n');
    const field = (k) => rest.find((l) => new RegExp(`^${k}:`, 'i').test(l.trim()))?.trim().replace(new RegExp(`^${k}:`, 'i'), '').trim() ?? '';
    return {
      n: Number(head.match(/^Step\s+(\d+)/i)[1]), title: head.trim(),
      acs: field('ACs').match(AC_ID) ?? [],
      edits: field('Edits').split(',').map((s) => s.trim().replace(/^`|`$/g, '')).filter(Boolean),
    };
  });
}

/** Evidence of EVIDENCE.md: "## AC-01" blocks with "Result: pass|fail" and "Shown by:" or "Redgreen:" paths in backticks. */
export function evidence(text) {
  return Object.fromEntries(text.split(/^## /m).slice(1).map((b) => {
    const [head, ...rest] = b.split('\n');
    const id = head.match(/AC-\d{2,}/)?.[0];
    const body = rest.join('\n');
    const result = body.match(/^Result:\s*(\w+)/im)?.[1]?.toLowerCase() ?? '';
    const paths = (kind) => [...body.matchAll(new RegExp(`^${kind}:(.*)$`, 'gim'))].flatMap((m) => [...m[1].matchAll(/`([^`]+)`/g)].map((x) => x[1]));
    return [id, { result, shown: paths('Shown by'), redgreen: paths('Redgreen') }];
  }).filter(([id]) => id));
}

const verdict = (lines) => (lines.some((l) => l.v === 'FAIL') ? 'FAIL' : lines.some((l) => l.v === 'INCOMPLETE') ? 'INCOMPLETE' : 'PASS');

function story(dir) {
  const t = read(join(dir, 'STORY.md'));
  if (t == null) return [{ v: 'INCOMPLETE', msg: 'STORY.md is missing' }];
  return ['Who', 'What', 'Why'].map((k) => {
    const line = t.match(new RegExp(`^\\s*[-*]?\\s*\\**${k}\\**:\\s*(.*)$`, 'im'))?.[1]?.trim();
    return line && !/^TODO\b/i.test(line) ? { v: 'PASS', msg: `${k}: ${line.slice(0, 80)}` } : { v: 'FAIL', msg: `no "${k}:" line with an answer` };
  });
}

function spec(dir) {
  const t = read(join(dir, 'SPEC.md'));
  if (t == null) return [{ v: 'INCOMPLETE', msg: 'SPEC.md is missing' }];
  const acs = criteria(t);
  if (!acs.length) return [{ v: 'FAIL', msg: 'no acceptance criteria (lines "- AC-01: <one testable sentence>")' }];
  const seen = new Set();
  return acs.map(({ id, text }) => {
    if (seen.has(id)) return { v: 'FAIL', msg: `${id} appears twice: ids are stable and unique` };
    seen.add(id);
    if (!text || /^TODO\b/i.test(text)) return { v: 'FAIL', msg: `${id} has no sentence` };
    return { v: 'PASS', msg: `${id} ${text.slice(0, 80)}` };
  });
}

function plan(dir) {
  const s = read(join(dir, 'SPEC.md')), p = read(join(dir, 'PLAN.md'));
  if (s == null || p == null) return [{ v: 'INCOMPLETE', msg: `${s == null ? 'SPEC.md' : 'PLAN.md'} is missing` }];
  const ids = new Set(criteria(s).map((a) => a.id));
  const list = steps(p);
  if (!list.length) return [{ v: 'FAIL', msg: 'no "## Step N: <title>" blocks in PLAN.md' }];
  const out = [];
  for (const st of list) {
    if (!st.acs.length) out.push({ v: 'FAIL', msg: `Step ${st.n} names no AC ("ACs: AC-01")` });
    for (const a of st.acs) if (!ids.has(a)) out.push({ v: 'FAIL', msg: `Step ${st.n} names ${a}, which SPEC.md does not have` });
    if (!st.edits.length || st.edits.some((g) => /^TODO$/i.test(g))) out.push({ v: 'FAIL', msg: `Step ${st.n} has no "Edits:" globs (the files it may change)` });
  }
  for (const id of ids) {
    const by = list.filter((st) => st.acs.includes(id)).map((st) => st.n);
    out.push(by.length ? { v: 'PASS', msg: `${id} ← step ${by.join(', ')}` } : { v: 'FAIL', msg: `${id} has no step` });
  }
  return out;
}

function verify(dir) {
  const s = read(join(dir, 'SPEC.md')), e = read(join(dir, 'EVIDENCE.md'));
  if (s == null) return [{ v: 'INCOMPLETE', msg: 'SPEC.md is missing' }];
  const ev = evidence(e ?? '');
  const nonEmpty = (p) => { const f = resolve(dir, p); return existsSync(f) && statSync(f).isFile() && statSync(f).size > 0 ? f : null; };
  return criteria(s).map(({ id }) => {
    const x = ev[id];
    if (!x) return { v: 'INCOMPLETE', msg: `${id}: no evidence` };
    if (x.result === 'fail') return { v: 'FAIL', msg: `${id}: the evidence says it fails` };
    if (x.result !== 'pass') return { v: 'INCOMPLETE', msg: `${id}: no "Result: pass" or "Result: fail"` };
    const cited = [...x.shown, ...x.redgreen];
    if (!cited.length) return { v: 'INCOMPLETE', msg: `${id}: "Result: pass" cites no file ("Shown by:" or "Redgreen:")` };
    const missing = cited.filter((p) => !nonEmpty(p));
    if (missing.length) return { v: 'INCOMPLETE', msg: `${id}: cited file missing or empty: ${missing.join(', ')}` };
    for (const p of x.redgreen) {
      const t = readFileSync(nonEmpty(p), 'utf8');
      if (/NOT red\/green/.test(t)) return { v: 'FAIL', msg: `${id}: the red/green run in ${p} says NOT red/green` };
      if (!/red\/green: fails on the base/.test(t)) return { v: 'INCOMPLETE', msg: `${id}: ${p} is not a tools/redgreen.mjs result` };
    }
    return { v: 'PASS', msg: `${id}: ${cited.join(', ')}` };
  });
}

function implement(dir, step, done, root) {
  const active = join(root, 'log', 'flow-active');
  if (done) { rmSync(join(dir, '.boundary'), { force: true }); rmSync(active, { force: true }); return [{ v: 'PASS', msg: 'boundary cleared' }]; }
  const gate = plan(dir);
  if (verdict(gate) !== 'PASS') return [...gate, { v: 'FAIL', msg: 'the plan gate must pass before a step starts' }];
  const st = steps(read(join(dir, 'PLAN.md'))).find((x) => x.n === step);
  if (!st) return [{ v: 'FAIL', msg: `no Step ${step} in PLAN.md` }];
  writeFileSync(join(dir, '.boundary'), JSON.stringify({ step: st.n, title: st.title, acs: st.acs, edits: st.edits }, null, 1) + '\n');
  mkdirSync(dirname(active), { recursive: true });
  writeFileSync(active, resolve(dir) + '\n');
  return [{ v: 'PASS', msg: `step ${st.n} active: edits only in ${st.edits.join(', ')}` }];
}

export function check(dir, stage, { step, done, root = process.env.FLOW_ROOT || process.cwd() } = {}) {
  const fn = { story, spec, plan, verify }[stage];
  if (fn) return fn(dir);
  if (stage === 'implement') return implement(dir, step, done, root);
  return null;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const i = a.indexOf('--step');
  const step = i >= 0 ? Number(a.splice(i, 2)[1]) : null;
  const done = a.includes('--done');
  const [dir, stage] = a.filter((x) => x !== '--done');
  if (!dir || !existsSync(dir) || (stage === 'implement' && !done && !Number.isInteger(step))) {
    console.log('usage: flow-check.mjs <task-dir> story|spec|plan|verify   |   <task-dir> implement --step N | --done');
    process.exit(2);
  }
  const lines = check(resolve(dir), stage, { step, done });
  if (!lines) { console.log(`unknown stage ${stage}: story, spec, plan, implement, verify`); process.exit(2); }
  for (const l of lines) console.log(`${l.v.padEnd(10)} ${l.msg}`);
  const v = verdict(lines);
  console.log(`${stage}: ${v}`);
  process.exitCode = v === 'PASS' ? 0 : v === 'FAIL' ? 1 : 3;
}
