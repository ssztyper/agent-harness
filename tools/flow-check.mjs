#!/usr/bin/env node
// Gates of the task-flow skill, in code: the next stage starts only when this passes for the one before it.
// A model can skip a stage written in prose; it cannot skip a check that a script runs on the files.
//   node tools/flow-check.mjs <task-dir> ready      TASK.md is safe to hand to an unattended agent: a "# title", "Goal:",
//                                                   "Edits:" globs inside the repo, Priority high|normal|low, every
//                                                   "Open:" followed by an "Answer:"; no vague words in the Goal or the
//                                                   SPEC.md ACs (whole words: etc, various, some, properly, fast with no
//                                                   number ... see VAGUE); each problem line ends in "Fix: ..."
//   node tools/flow-check.mjs <task-dir> story      STORY.md says who, what, why and what is out of scope
//   node tools/flow-check.mjs <task-dir> spec       SPEC.md: acceptance criteria AC-01.. (unique, one sentence each); an
//                                                   Interface kind, and a failure-path AC when people or programs use it;
//                                                   decisions D-01.. with a reason and the option not taken (a cited
//                                                   decision record must exist); risks R-01.. each covered by an AC
//   node tools/flow-check.mjs <task-dir> plan       PLAN.md: every AC has a step, every step names existing ACs, Edits globs
//                                                   and a Test inside its Edits; Depends only on earlier waves; steps of
//                                                   one wave never share a file (they may run as parallel workers)
//   node tools/flow-check.mjs <task-dir> implement --step N   activate step N (its dependencies finished first)
//   node tools/flow-check.mjs <task-dir> implement --done     finish the active step and clear the boundary
//   node tools/flow-check.mjs <task-dir> verify     every step finished; EVIDENCE.md: every AC has a result and the file
//                                                   it cites; a review by someone other than the builder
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
      wave: Number(field('Wave')) || null,
      depends: [...field('Depends').matchAll(/\d+/g)].map((m) => Number(m[0])),
      test: field('Test').replace(/^`|`$/g, ''),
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

/** Body of a "## <name>" section (case-insensitive), or null. */
export function section(text, name) {
  const b = text.split(/^## /m).slice(1).find((x) => x.split('\n')[0].trim().toLowerCase() === name.toLowerCase());
  return b == null ? null : b.split('\n').slice(1).join('\n');
}
const items = (body, prefix) => [...(body ?? '').matchAll(new RegExp(`^\\s*[-*]?\\s*(${prefix}-\\d{2,})\\s*[:.)-]?\\s*(.*)$`, 'gm'))].map((m) => ({ id: m[1], text: m[2].trim() }));
const KINDS = ['ui', 'api', 'cli', 'job', 'lib', 'none'];

/** Glob match with the boundary guard's rules: ** crosses folders, * and ? do not. */
export function globMatch(glob, path) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(path);
}

/** Literal part of a glob before its first wildcard: two globs may touch the same file when one prefix starts the other. */
const literal = (g) => g.split(/[*?[{]/)[0];
export const mayOverlap = (a, b) => { const x = literal(a), y = literal(b); return x.startsWith(y) || y.startsWith(x); };

const verdict = (lines) => (lines.some((l) => l.v === 'FAIL') ? 'FAIL' : lines.some((l) => l.v === 'INCOMPLETE') ? 'INCOMPLETE' : 'PASS');

// Ready: a short human task (TASK.md) an unattended agent can start without asking anything.
const NAME_CASES = 'name the cases (list them)';
const SAY_WHAT = 'say what exactly, as a check someone can run';
/** Vague words: a regex over one line (whole words; case-insensitive unless noted) and the fix an agent can apply. */
export const VAGUE = [
  [/\betc\b\.?/i, 'etc', NAME_CASES], [/\band so on\b/i, 'and so on', NAME_CASES], [/\band more\b/i, 'and more', NAME_CASES],
  [/\bvarious\b/i, 'various', NAME_CASES], [/\bsome\b/i, 'some', NAME_CASES],
  [/\bhandl(?:e|es|ing)\s+(?:all\s+)?edge\s+cases\b/i, 'handle edge cases', NAME_CASES],
  [/\bappropriate(?:ly)?\b/i, 'appropriate', SAY_WHAT], [/\bproperly\b/i, 'properly', SAY_WHAT],
  [/\bas needed\b/i, 'as needed', 'say when, and what then'], [/\bif possible\b/i, 'if possible', 'say whether it is required'],
  [/\breasonabl[ey]\b/i, 'reasonable', 'give a number or a rule'], [/\brobust\b/i, 'robust', 'name the failures it must survive'],
  [/\buser-friendly\b/i, 'user-friendly', SAY_WHAT], [/\bnice\b/i, 'nice', SAY_WHAT],
  [/\bshould work\b/i, 'should work', 'name the command and the output that show it works'],
  // TODO/TBD only in capitals, so a "todo list" app is not vague.
  [/\b(?:TODO|TBD|FIXME)\b/, 'TODO', 'fill it in, or ask it as an "Open:" line'],
];
const SPEED = /\b(?:fast|faster|quick|quickly)\b/i;

/** Vague-word hits in one line: [{word, fix}]. "fast"/"quick" count only when their sentence in the paragraph (default:
 * the line) has no number. */
export function vagueHits(line, paragraph = line) {
  const hits = VAGUE.filter(([re]) => re.test(line)).map(([, word, fix]) => ({ word, fix }));
  const unnumbered = paragraph.split(/(?<=[.;!?])\s+/).some((x) => SPEED.test(x) && !/\d/.test(x));
  if (SPEED.test(line) && unnumbered) hits.push({ word: line.match(SPEED)[0].toLowerCase(), fix: 'give a number ("under 200 ms")' });
  return hits;
}

const FIELD = /^\s*[-*]?\s*\**(Goal|Edits|Priority|Open|Answer)\**:\s*(.*)$/i;
const unset = (s) => !s || /^TODO\b/i.test(s);

/**
 * Problems of a TASK.md (and the SPEC.md acceptance criteria, when given) as verdict lines {v, msg}.
 * INCOMPLETE: something is missing; FAIL: something is there but vague or malformed. Every non-PASS line ends in "Fix:".
 */
export function readyProblems(taskMd, specMd = null) {
  if (taskMd == null) return [{ v: 'INCOMPLETE', msg: 'TASK.md is missing. Fix: copy templates/task-flow/TASK.md into the task folder and fill it in' }];
  // HTML comments are notes for the writer (the template's optional example), not fields.
  const lines = taskMd.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, '')).split('\n');
  const out = [];
  const title = lines.map((l) => l.match(/^#\s+(.*\S)\s*$/)?.[1]).find(Boolean);
  if (unset(title)) out.push({ v: 'INCOMPLETE', msg: 'no "# <title>" line. Fix: add a first line "# <what changes, in a few words>"' });
  else out.push({ v: 'PASS', msg: `title: ${title.slice(0, 80)}` });
  // Fields in order, with their line numbers; Goal continues over the following plain lines (one paragraph).
  const fields = [];
  lines.forEach((l, i) => {
    const m = l.match(FIELD);
    if (m) fields.push({ k: m[1].toLowerCase(), val: m[2].trim(), lines: [{ n: i + 1, text: m[2] }] });
    else if (fields.at(-1)?.k === 'goal' && l.trim() && !/^#/.test(l) && fields.at(-1).lines.at(-1).n === i) fields.at(-1).lines.push({ n: i + 1, text: l });
  });
  const goal = fields.find((f) => f.k === 'goal');
  if (!goal || unset(goal.val)) out.push({ v: 'INCOMPLETE', msg: 'no "Goal:" line. Fix: add "Goal: <what is true when the task is done>", one paragraph' });
  else {
    const before = out.length;
    const para = goal.lines.map((x) => x.text).join(' ');
    for (const { n, text } of goal.lines) for (const h of vagueHits(text, para)) out.push({ v: 'FAIL', msg: `TASK.md:${n} vague word "${h.word}" in Goal. Fix: ${h.fix}` });
    if (out.length === before) out.push({ v: 'PASS', msg: `Goal: ${goal.lines.map((x) => x.text.trim()).join(' ').slice(0, 80)}` });
  }
  const editFields = fields.filter((f) => f.k === 'edits');
  const globs = editFields.flatMap((f) => f.val.split(',').map((s) => s.trim().replace(/^`|`$/g, '')).filter((g) => g && !/^TODO$/i.test(g)));
  if (!globs.length) out.push({ v: 'INCOMPLETE', msg: 'no "Edits:" line with a glob. Fix: add "Edits: src/area/**, test/area.test.js", the only files the task may change' });
  for (const g of globs) {
    if (/^(?:\/|~|[A-Za-z]:[\\/]|\\)/.test(g)) out.push({ v: 'FAIL', msg: `Edits glob "${g}" is absolute. Fix: write it relative to the repo root` });
    else if (g.split(/[\\/]/).includes('..')) out.push({ v: 'FAIL', msg: `Edits glob "${g}" leaves the repo (..). Fix: name a path inside the repo` });
  }
  if (globs.length && !out.some((l) => l.v === 'FAIL' && l.msg.startsWith('Edits'))) out.push({ v: 'PASS', msg: `Edits: ${globs.join(', ')}` });
  for (const p of fields.filter((f) => f.k === 'priority')) {
    if (!['high', 'normal', 'low'].includes(p.val.toLowerCase())) out.push({ v: 'FAIL', msg: `TASK.md:${p.lines[0].n} Priority "${p.val}" is not high, normal or low. Fix: write one of them, or drop the line (normal)` });
  }
  // Open questions: each one answered on the next field line, and asked once.
  const asked = new Map();
  fields.forEach((f, i) => {
    if (f.k !== 'open') return;
    const n = f.lines[0].n;
    const key = f.val.toLowerCase().replace(/[\s?.!]+/g, ' ').trim();
    if (asked.has(key)) out.push({ v: 'FAIL', msg: `TASK.md:${n} Open question repeats line ${asked.get(key)}: "${f.val.slice(0, 60)}". Fix: keep one of them` });
    else asked.set(key, n);
    const next = fields[i + 1];
    if (next?.k !== 'answer' || unset(next.val) || /^TBD\b/i.test(next.val)) out.push({ v: 'INCOMPLETE', msg: `TASK.md:${n} Open question has no answer: "${f.val.slice(0, 60)}". Fix: add "Answer: <text>" on the next line` });
  });
  // Acceptance criteria of a SPEC.md, when the task has one, are held to the same words.
  if (specMd != null) {
    specMd.split('\n').forEach((l, i) => {
      const m = l.match(/^\s*[-*]?\s*(AC-\d{2,})\s*[:.)-]?\s*(.*)$/);
      if (m) for (const h of vagueHits(m[2])) out.push({ v: 'FAIL', msg: `SPEC.md:${i + 1} vague word "${h.word}" in ${m[1]}. Fix: ${h.fix}` });
    });
  }
  return out;
}

function ready(dir) {
  return readyProblems(read(join(dir, 'TASK.md')), read(join(dir, 'SPEC.md')));
}

function story(dir) {
  const t = read(join(dir, 'STORY.md'));
  if (t == null) return [{ v: 'INCOMPLETE', msg: 'STORY.md is missing' }];
  return ['Who', 'What', 'Why', 'Out of scope'].map((k) => {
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
  const out = acs.map(({ id, text }) => {
    if (seen.has(id)) return { v: 'FAIL', msg: `${id} appears twice: ids are stable and unique` };
    seen.add(id);
    if (!text || /^TODO\b/i.test(text)) return { v: 'FAIL', msg: `${id} has no sentence` };
    return { v: 'PASS', msg: `${id} ${text.slice(0, 80)}` };
  });
  // Interface: who or what uses the change decides which states the spec must name.
  const kind = (section(t, 'Interface') ?? '').match(/^\s*[-*]?\s*Kind:\s*(\w+)/im)?.[1]?.toLowerCase();
  if (!kind || !KINDS.includes(kind)) out.push({ v: 'FAIL', msg: `no "## Interface" with "Kind: ${KINDS.join('|')}"` });
  else if (kind !== 'none' && kind !== 'lib' && !acs.some((a) => /\[(error|refuse|limit)\]/i.test(a.text))) {
    out.push({ v: 'FAIL', msg: `Kind: ${kind} is used by people or programs: add an AC tagged [error], [refuse] or [limit] for what happens when it goes wrong` });
  } else out.push({ v: 'PASS', msg: `Interface: ${kind}` });
  // Decisions: each says why and what was not chosen; a cited record must exist.
  const dec = section(t, 'Decisions');
  if (dec == null) out.push({ v: 'FAIL', msg: 'no "## Decisions" section (write "- none" when nothing was decided)' });
  else {
    const ds = items(dec, 'D');
    if (!ds.length && !/^\s*[-*]?\s*none\b/im.test(dec)) out.push({ v: 'FAIL', msg: '"## Decisions" has no D-01 lines and does not say "none"' });
    for (const d of ds) {
      if (!/\bbecause\b/i.test(d.text)) out.push({ v: 'FAIL', msg: `${d.id} gives no reason ("because …")` });
      else if (!/\binstead of\b/i.test(d.text)) out.push({ v: 'FAIL', msg: `${d.id} names no option it did not take ("instead of …")` });
      else {
        const rec = d.text.match(/record:\s*`?([^`\s]+)`?/i)?.[1];
        const root = process.env.FLOW_ROOT || process.cwd();
        if (rec && !existsSync(resolve(root, rec)) && !existsSync(resolve(dir, rec))) out.push({ v: 'FAIL', msg: `${d.id} cites ${rec}, which does not exist` });
        else out.push({ v: 'PASS', msg: `${d.id} ${d.text.slice(0, 70)}` });
      }
    }
  }
  // Risks: each one is covered by an acceptance criterion, so it gets tested.
  for (const r of items(section(t, 'Risks'), 'R')) {
    const by = r.text.match(AC_ID) ?? [];
    const bad = by.filter((a) => !seen.has(a));
    out.push(!by.length ? { v: 'FAIL', msg: `${r.id} is covered by no AC ("→ AC-03")` }
      : bad.length ? { v: 'FAIL', msg: `${r.id} names ${bad.join(', ')}, which SPEC.md does not have` } : { v: 'PASS', msg: `${r.id} ← ${by.join(', ')}` });
  }
  return out;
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
  // Waves: no wave means one step after the other. A step depends only on steps of an earlier wave.
  const waveOf = (st) => st.wave ?? st.n;
  const byN = new Map(list.map((st) => [st.n, st]));
  for (const st of list) {
    for (const d of st.depends) {
      const dep = byN.get(d);
      if (!dep) out.push({ v: 'FAIL', msg: `Step ${st.n} depends on Step ${d}, which PLAN.md does not have` });
      else if (waveOf(dep) >= waveOf(st)) out.push({ v: 'FAIL', msg: `Step ${st.n} (wave ${waveOf(st)}) depends on Step ${d} (wave ${waveOf(dep)}): a dependency belongs to an earlier wave` });
    }
    // The step writes its own test: the test file lies inside its Edits, or it says why there is none.
    if (!st.test) out.push({ v: 'FAIL', msg: `Step ${st.n} has no "Test:" (the test file it adds or changes, or "none: <why>")` });
    else if (!/^none\b/i.test(st.test) && !st.edits.some((g) => globMatch(g, st.test))) out.push({ v: 'FAIL', msg: `Step ${st.n}: Test ${st.test} is outside its Edits, so the step could not write it` });
    else if (/^none\b/i.test(st.test) && !/^none\s*[:—-]\s*\S/i.test(st.test)) out.push({ v: 'FAIL', msg: `Step ${st.n}: "Test: none" needs a reason ("none: docs only")` });
  }
  // Steps of one wave may run as parallel workers: they must not share a file.
  for (const a of list) for (const b of list) {
    if (a.n >= b.n || waveOf(a) !== waveOf(b)) continue;
    const clash = a.edits.flatMap((x) => b.edits.filter((y) => mayOverlap(x, y)).map((y) => `${x} / ${y}`));
    if (clash.length) out.push({ v: 'FAIL', msg: `Steps ${a.n} and ${b.n} share wave ${waveOf(a)} and may edit the same files (${clash[0]}): merge them or move one to a later wave` });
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
  const extra = [];
  const p = read(join(dir, 'PLAN.md'));
  if (p != null) {
    const open = steps(p).map((st) => st.n).filter((n) => !finished(dir).includes(n));
    extra.push(open.length ? { v: 'INCOMPLETE', msg: `Step ${open.join(', ')} not finished (implement --done)` } : { v: 'PASS', msg: 'every step finished' });
  }
  // A review by someone other than the builder: an agent never grades its own work.
  const rev = section(e ?? '', 'Review');
  const filled = (v) => (v && !/^todo\b/.test(v) ? v : undefined);
  const builtBy = filled((e ?? '').match(/^Built by:\s*(.+)$/im)?.[1]?.trim().toLowerCase());
  const by = filled(rev?.match(/^By:\s*(.+)$/im)?.[1]?.trim().toLowerCase());
  const rv = filled(rev?.match(/^Verdict:\s*(\w+)/im)?.[1]?.toLowerCase());
  if (!rev || !by || !rv) extra.push({ v: 'INCOMPLETE', msg: 'no "## Review" with "By:" and "Verdict: pass|fail|incomplete"' });
  else if (!builtBy) extra.push({ v: 'INCOMPLETE', msg: 'no "Built by:" line, so the review cannot be shown to be independent' });
  else if (by === builtBy) extra.push({ v: 'FAIL', msg: `the review is by the builder (${by}): ask another agent or person` });
  else if (rv === 'fail') extra.push({ v: 'FAIL', msg: `the review by ${by} says fail` });
  else if (rv !== 'pass') extra.push({ v: 'INCOMPLETE', msg: `the review by ${by} says ${rv}` });
  else extra.push({ v: 'PASS', msg: `reviewed by ${by}` });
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
  }).concat(extra);
}

const progressFile = (dir) => join(dir, '.progress.json');
export const finished = (dir) => { try { return JSON.parse(readFileSync(progressFile(dir), 'utf8')).done ?? []; } catch { return []; } };

function implement(dir, step, done, root) {
  const active = join(root, 'log', 'flow-active');
  if (done) {
    const b = (() => { try { return JSON.parse(readFileSync(join(dir, '.boundary'), 'utf8')); } catch { return null; } })();
    if (b) writeFileSync(progressFile(dir), JSON.stringify({ done: [...new Set([...finished(dir), b.step])].sort((x, y) => x - y) }) + '\n');
    rmSync(join(dir, '.boundary'), { force: true }); rmSync(active, { force: true });
    return [{ v: 'PASS', msg: b ? `step ${b.step} finished; boundary cleared` : 'no active step; boundary cleared' }];
  }
  const gate = plan(dir);
  if (verdict(gate) !== 'PASS') return [...gate, { v: 'FAIL', msg: 'the plan gate must pass before a step starts' }];
  const st = steps(read(join(dir, 'PLAN.md'))).find((x) => x.n === step);
  if (!st) return [{ v: 'FAIL', msg: `no Step ${step} in PLAN.md` }];
  const open = st.depends.filter((d) => !finished(dir).includes(d));
  if (open.length) return [{ v: 'FAIL', msg: `Step ${step} depends on Step ${open.join(', ')}, not finished yet (implement --done after each step)` }];
  writeFileSync(join(dir, '.boundary'), JSON.stringify({ step: st.n, title: st.title, acs: st.acs, edits: st.edits }, null, 1) + '\n');
  mkdirSync(dirname(active), { recursive: true });
  writeFileSync(active, resolve(dir) + '\n');
  return [{ v: 'PASS', msg: `step ${st.n} active: edits only in ${st.edits.join(', ')}` }];
}

export function check(dir, stage, { step, done, root = process.env.FLOW_ROOT || process.cwd() } = {}) {
  const fn = { ready, story, spec, plan, verify }[stage];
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
    console.log('usage: flow-check.mjs <task-dir> ready|story|spec|plan|verify   |   <task-dir> implement --step N | --done');
    process.exit(2);
  }
  const lines = check(resolve(dir), stage, { step, done });
  if (!lines) { console.log(`unknown stage ${stage}: ready, story, spec, plan, implement, verify`); process.exit(2); }
  for (const l of lines) console.log(`${l.v.padEnd(10)} ${l.msg}`);
  const v = verdict(lines);
  console.log(`${stage}: ${v}`);
  process.exitCode = v === 'PASS' ? 0 : v === 'FAIL' ? 1 : 3;
}
