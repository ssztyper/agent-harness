#!/usr/bin/env node
// One TASK.md parser for every tool that reads a task (flow-check ready, queue, review-card), so a field the ready
// gate checked is the same field the queue acts on. Zero dependencies; import it, or run it to print the parse:
//   node tools/task-file.mjs <TASK.md>      prints parseTask() as JSON
// parseTask(text) -> { title, goal, edits, priority, verify, open, problems }
//   title     the first "# <title>" line, or null
//   goal      the Goal paragraph: its own line plus every following line until the next field or heading (list
//             lines and blank lines included; an empty "Goal:" takes the lines below), or null
//   edits     every glob of every Edits line, split at commas outside braces, quotes/backticks and a leading ./ removed;
//             placeholders (TBD, TODO, none, n/a) are left out and reported
//   priority  high|normal|low as written (lowercased); "normal" when there is no Priority line
//   verify    the one-line "Verify: <command>" (surrounding backticks removed), or null
//   open      [{q, answer}] for each "Open:" / "Open question:" line; answer is the "Answer:" field right after it, or
//             null when there is none or it says ?, unknown, TODO, TBD
//   problems  [{level: 'FAIL'|'INCOMPLETE', line, field, msg, fix}]: line is 1-based or null; msg has no "Fix:"
// What is not a field: anything inside an HTML comment (an unclosed <!-- hides the rest of the file) or a fenced code
// block. Field forms: "Field:", "- Field:", "**Field:**", "**Field**:". Edits that escape the repo after brace
// expansion (.., absolute, ~, $VAR, C:) and a bare ** or * fail; so do a second Goal, Priority or Verify line.
// The ready gate's vague words (VAGUE, vagueHits) live here too, because Goal and SPEC.md ACs share them.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NAME_CASES = 'name the cases (list them)';
const SAY_WHAT = 'say what exactly, as a check someone can run';
const GIVE_NUMBER = 'give a number or a rule';
/** Vague words: a regex over one line (whole words; case-insensitive unless noted) and the fix an agent can apply. */
export const VAGUE = [
  [/\betc\b\.?/i, 'etc', NAME_CASES], [/\band so on\b/i, 'and so on', NAME_CASES], [/\band more\b/i, 'and more', NAME_CASES],
  [/\bvarious\b/i, 'various', NAME_CASES], [/\bsome\b/i, 'some', NAME_CASES],
  [/\bhandl(?:e|es|ing)\s+(?:all\s+)?edge\s+cases\b/i, 'handle edge cases', NAME_CASES],
  [/\be\.g\./i, 'e.g.', NAME_CASES], [/\.\.\.|…/, '...', NAME_CASES],
  [/\bmany\b/i, 'many', GIVE_NUMBER], [/\bseveral\b/i, 'several', GIVE_NUMBER], [/\bfew\b/i, 'few', GIVE_NUMBER],
  [/\bappropriate(?:ly)?\b/i, 'appropriate', SAY_WHAT], [/\bproperly\b/i, 'properly', SAY_WHAT],
  [/\bas needed\b/i, 'as needed', 'say when, and what then'], [/\bif possible\b/i, 'if possible', 'say whether it is required'],
  [/\breasonabl[ey]\b/i, 'reasonable', GIVE_NUMBER], [/\brobust\b/i, 'robust', 'name the failures it must survive'],
  [/\buser[- ]friendly\b/i, 'user-friendly', SAY_WHAT], [/\bnice\b/i, 'nice', SAY_WHAT], [/\bsimple\b/i, 'simple', SAY_WHAT],
  [/\bbetter\b/i, 'better', 'say than what, by how much'], [/\bimprov(?:e|es|ed|ing|ement|ements)\b/i, 'improve', 'say from what to what'],
  [/\befficient(?:ly)?\b/i, 'efficient', GIVE_NUMBER],
  [/\bshould work\b/i, 'should work', 'name the command and the output that show it works'],
  // TODO/TBD only in capitals, so a "todo list" app is not vague.
  [/\b(?:TODO|TBD|FIXME)\b/, 'TODO', 'fill it in, or ask it as an "Open:" line'],
];
const SPEED = /\b(?:fast|faster|fastest|quick|quicker|quickly)\b/i;
/** A number with its unit: "200 ms", "2 seconds", "95%", "50 req/s", "1000 items", "3x". */
const MEASURE = /\d+(?:[.,]\d+)?\s*(?:%|(?:ms|milliseconds?|s|secs?|seconds?|mins?|minutes?|h|hrs?|hours?|days?|req\/s|requests?|rps|qps|items?|rows?|records?|files?|lines?|kb|mb|gb|fps|x|times)\b)/i;

/** Vague-word hits in one line: [{word, fix}]. "fast"/"quick" count only when their sentence in the paragraph (default:
 * the line) has no number followed by a unit. */
export function vagueHits(line, paragraph = line) {
  const hits = VAGUE.filter(([re]) => re.test(line)).map(([, word, fix]) => ({ word, fix }));
  const unmeasured = paragraph.split(/(?<=[.;!?])\s+/).some((x) => SPEED.test(x) && !MEASURE.test(x));
  if (SPEED.test(line) && unmeasured) hits.push({ word: line.match(SPEED)[0].toLowerCase(), fix: 'give a number with its unit ("under 200 ms")' });
  return hits;
}

/**
 * Lines of a Markdown text with HTML comments and fenced code blanked, line numbers kept: [{n, text, hidden}].
 * hidden: the line had text that was all comment or code, so it does not end a paragraph.
 */
export function visibleLines(text) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n');
  // An inline comment becomes a space; a multi-line one keeps its newlines; an unclosed one hides the rest.
  s = s.replace(/<!--[\s\S]*?-->/g, (c) => (c.includes('\n') ? c.replace(/[^\n]/g, '') : ' '));
  const open = s.indexOf('<!--');
  if (open >= 0) s = s.slice(0, open) + s.slice(open).replace(/[^\n]/g, '');
  const raw = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  let fence = null;
  return s.split('\n').map((l, i) => {
    const f = l.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; return { n: i + 1, text: '', hidden: true }; }
    if (f) { fence = f[1]; return { n: i + 1, text: '', hidden: true }; }
    return { n: i + 1, text: l, hidden: !l.trim() && !!(raw[i] ?? '').trim() };
  });
}

const FIELD = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(Goal|Edits|Priority|Verify|Answer|Open(?:\s+[A-Za-z]+){0,3})(?:\s*(?:\*\*|__)\s*:|\s*:\s*(?:\*\*|__)?)\s*(.*)$/i;
const PLACEHOLDER = /^(?:TBD|TBC|TODO|FIXME|none|n\/?a|-+|\?+)(?:\b|$)/i;
const NO_ANSWER = /^(?:\?+|unknown|not known|TODO|TBD|TBC)(?:\b|$)/i;
const unset = (s) => !s || /^TODO\b/i.test(s);
const clean = (g) => g.trim().replace(/^["'`]+|["'`]+$/g, '').trim().replace(/^(?:\.\/)+/, '');

/** Split at commas outside {braces}. */
function splitGlobs(s) {
  const out = []; let depth = 0, cur = '';
  for (const c of s) {
    if (c === '{') depth++; else if (c === '}') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out.map(clean).filter(Boolean);
}

/** Brace expansion, nested: "{a,b{c,d}}/x" -> a/x, bc/x, bd/x. */
export function expandBraces(g) {
  const i = g.indexOf('{');
  if (i < 0) return [g];
  let depth = 0, j = i, parts = [], start = i + 1;
  for (; j < g.length; j++) {
    if (g[j] === '{') depth++;
    else if (g[j] === '}' && --depth === 0) break;
    else if (g[j] === ',' && depth === 1) { parts.push(g.slice(start, j)); start = j + 1; }
  }
  if (j >= g.length) return [g];
  parts.push(g.slice(start, j));
  if (parts.length === 1) return expandBraces(g.slice(0, i) + '\u0000' + g.slice(j + 1)).map((x) => x.replace('\u0000', `{${parts[0]}}`));
  return parts.flatMap((p) => expandBraces(g.slice(0, i) + p + g.slice(j + 1)));
}

/** Why a glob may not be an Edits glob, or null. */
export function globEscape(g) {
  for (const x of expandBraces(g).map(clean)) {
    if (/\$|%[A-Za-z_]+%/.test(x)) return { msg: `Edits glob "${g}" names a variable`, fix: 'write the path relative to the repo root, without $VAR' };
    if (/^(?:\/|\\|~|[A-Za-z]:)/.test(x)) return { msg: `Edits glob "${g}" is absolute`, fix: 'write it relative to the repo root' };
    if (x.split(/[\\/]/).includes('..')) return { msg: `Edits glob "${g}" leaves the repo (..)`, fix: 'name a path inside the repo' };
    if (!x || x.split(/[\\/]/).filter(Boolean).every((seg) => /^(?:\*+|\.)$/.test(seg))) {
      return { msg: `Edits glob "${g}" names the whole repo`, fix: 'name the folders and files the task changes, such as "src/report/**"' };
    }
  }
  return null;
}

/** Parse a TASK.md. See the header for the shape. */
export function parseTask(text) {
  const lines = visibleLines(text);
  const problems = [];
  const add = (level, line, field, msg, fix) => problems.push({ level, line, field, msg, fix });
  const titleLine = lines.find((l) => /^#\s+\S/.test(l.text));
  const title = titleLine ? titleLine.text.replace(/^#\s+/, '').trim() : null;
  // Fields in order; Goal takes every following non-field line until the next field or heading.
  const fields = [];
  let inGoal = false;
  for (const l of lines) {
    const m = l.text.match(FIELD);
    if (m) {
      const k = /^open/i.test(m[1]) ? 'open' : m[1].toLowerCase();
      fields.push({ k, val: m[2].trim(), n: l.n, lines: [{ n: l.n, text: m[2] }] });
      inGoal = k === 'goal';
    } else if (/^\s{0,3}#/.test(l.text)) inGoal = false;
    else if (inGoal && l.text.trim()) fields.at(-1).lines.push({ n: l.n, text: l.text });
  }
  const of = (k) => fields.filter((f) => f.k === k);
  for (const k of ['goal', 'priority', 'verify']) {
    const fs = of(k);
    const name = k[0].toUpperCase() + k.slice(1);
    for (const f of fs.slice(1)) add('FAIL', f.n, k, `${name} appears twice (lines ${fs[0].n} and ${f.n})`, `keep one "${name}:" line`);
  }
  if (!title || unset(title)) add('INCOMPLETE', null, 'title', 'no "# <title>" line', 'add a first line "# <what changes, in a few words>"');
  // Goal.
  const g = of('goal')[0];
  const goalText = g ? g.lines.map((x) => x.text.trim()).filter(Boolean).join(' ') : '';
  const goal = goalText && !unset(goalText) ? goalText : null;
  if (!goal) add('INCOMPLETE', null, 'goal', 'no "Goal:" line', 'add "Goal: <what is true when the task is done>", one paragraph');
  else for (const { n, text: t } of g.lines) for (const h of vagueHits(t, goalText)) add('FAIL', n, 'goal', `vague word "${h.word}" in Goal`, h.fix);
  // Edits: every line, every glob.
  const edits = [];
  for (const f of of('edits')) {
    for (const x of splitGlobs(f.val)) {
      if (PLACEHOLDER.test(x)) { add('INCOMPLETE', f.n, 'edits', `Edits "${x}" is a placeholder`, 'name the files the task may change, such as "src/report/**, test/report.test.js"'); continue; }
      const bad = globEscape(x);
      if (bad) add('FAIL', f.n, 'edits', bad.msg, bad.fix);
      edits.push(x);
    }
  }
  if (!edits.length && !problems.some((p) => p.field === 'edits')) {
    add('INCOMPLETE', null, 'edits', 'no "Edits:" line with a glob', 'add "Edits: src/area/**, test/area.test.js", the only files the task may change');
  }
  // Priority.
  const p = of('priority')[0];
  const priority = p ? p.val.toLowerCase() : 'normal';
  for (const f of of('priority')) {
    if (!['high', 'normal', 'low'].includes(f.val.toLowerCase())) add('FAIL', f.n, 'priority', `Priority "${f.val}" is not high, normal or low`, 'write one of them, or drop the line (normal)');
  }
  // Verify: one optional command line.
  const v = of('verify')[0];
  const verify = v ? v.val.replace(/^`+|`+$/g, '').trim() || null : null;
  if (v && (!verify || PLACEHOLDER.test(verify))) add('INCOMPLETE', v.n, 'verify', '"Verify:" names no command', 'write the one command that checks the task ("Verify: npm test"), or drop the line');
  // Open questions: each answered by the field right after it, and asked once.
  const open = [];
  const asked = new Map();
  fields.forEach((f, i) => {
    if (f.k !== 'open') return;
    const key = f.val.toLowerCase().replace(/[\s?.!]+/g, ' ').trim();
    if (asked.has(key)) add('FAIL', f.n, 'open', `Open question repeats line ${asked.get(key)}: "${f.val.slice(0, 60)}"`, 'keep one of them');
    else asked.set(key, f.n);
    const next = fields[i + 1];
    const answer = next?.k === 'answer' && next.val && !NO_ANSWER.test(next.val) ? next.val : null;
    if (!answer) add('INCOMPLETE', f.n, 'open', `Open question has no answer: "${f.val.slice(0, 60)}"`, 'add "Answer: <text>" on the next line');
    open.push({ q: f.val, answer });
  });
  return { title, goal, edits, priority, verify, open, problems };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const f = process.argv[2];
  if (!f) { console.log('usage: task-file.mjs <TASK.md>'); process.exit(2); }
  console.log(JSON.stringify(parseTask(readFileSync(f, 'utf8')), null, 1));
}
