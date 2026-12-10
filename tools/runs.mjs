#!/usr/bin/env node
// Run records: one file per session that changes the repo, runs/YYYY-MM-DD-<slug>.md, the handoff another session
// resumes from (its first unchecked Progress box). They are on when the project has a runs/ folder.
//   node tools/runs.mjs new <slug> [--title "..."] < first-prompt.txt   create the record; the Goal is the prompt, word
//                                                                       for word, with key shapes hidden
//   node tools/runs.mjs check [<file>...]      every record (or those named) has its sections, a Goal and a Progress
//                                              box, and each "Used" line names exactly one KEEP.md line; exit 1 if not
//   node tools/runs.mjs used [--stale <days>]  per KEEP.md finding: how many records used it and when last; with
//                                              --stale, the findings no record used in that many days (a proposal to
//                                              merge or remove, never an edit)
// The Stop hook that asks for a record is hooks/runs-stop.mjs.
// A use is a line under "## Memories": - Used: "<words>" — what it changed. The quoted words must occur in exactly
// one KEEP.md finding, so a use stays tied to its finding without ids. Options: --root <dir>, --keep <file>.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hide } from '../workers/phone/gather.mjs';

const SECTIONS = ['Goal', 'Progress', 'Log', 'Decisions', 'What changed', 'Verification', 'Open ends', 'Memories'];
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const root = resolve(opt('--root', process.env.CLAUDE_PROJECT_DIR || process.cwd()));
const runsDir = join(root, 'runs');
const keepFile = resolve(root, opt('--keep', 'KEEP.md'));
const pad = (n) => String(n).padStart(2, '0');
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const records = () => (existsSync(runsDir) ? readdirSync(runsDir).filter((f) => /^\d{4}-\d{2}-\d{2}-.+\.md$/.test(f)).sort() : []);
const section = (text, name) => {
  const m = text.match(new RegExp(`^## ${name}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
  return m ? m[1] : null;
};
const findings = () => (existsSync(keepFile) ? readFileSync(keepFile, 'utf8').split('\n').filter((l) => l.startsWith('- ')) : []);
// Each "Used" line of a record, resolved to the one KEEP.md finding its quoted words name.
function uses(text, keep) {
  const out = [];
  for (const line of (section(text, 'Memories') ?? '').split('\n')) {
    const m = line.match(/^- Used:\s*"([^"]{12,})"/);
    if (!m) { if (/^- Used:/.test(line)) out.push({ line, error: 'quote at least 12 characters of the finding in "..."' }); continue; }
    const hits = keep.filter((k) => k.includes(m[1]));
    out.push(hits.length === 1 ? { line, finding: hits[0] } : { line, error: hits.length ? `matches ${hits.length} KEEP.md lines` : 'matches no KEEP.md line' });
  }
  return out;
}

function check(files) {
  const keep = findings();
  const problems = [];
  for (const f of files) {
    const text = readFileSync(join(runsDir, f), 'utf8');
    for (const s of SECTIONS) if (section(text, s) === null) problems.push(`${f}: no "## ${s}" section`);
    if (!(section(text, 'Goal') ?? '').trim()) problems.push(`${f}: the Goal is empty`);
    if (!/^- \[[ x]\] /m.test(section(text, 'Progress') ?? '')) problems.push(`${f}: Progress has no "- [ ]" step to resume from`);
    for (const u of uses(text, keep)) if (u.error) problems.push(`${f}: ${u.line.trim()} — ${u.error}`);
  }
  return problems;
}

const cmd = args[0];
if (cmd === 'new') {
  const slug = args[1];
  if (!slug || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(slug)) { console.error('usage: runs.mjs new <slug: a-z, 0-9, ->'); process.exit(2); }
  const file = join(runsDir, `${today()}-${slug}.md`);
  if (existsSync(file)) { console.error(`${file} exists: update it instead of starting a second record`); process.exit(2); }
  const goal = hide(process.stdin.isTTY ? '' : readFileSync(0, 'utf8')).trim();
  if (!goal) { console.error('give the first prompt on stdin: the Goal is that prompt, word for word'); process.exit(2); }
  let branch = '';
  try { branch = execFileSync('git', ['-C', root, 'branch', '--show-current'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
  const now = new Date();
  const tpl = readFileSync(new URL('../templates/RUN.md', import.meta.url), 'utf8');
  const quoted = goal.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
  const body = tpl.replace('{{title}}', opt('--title', slug.replace(/-/g, ' '))).replace('{{started}}', `${today(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}`)
    .replace('{{branch}}', branch ? `\`${branch}\`` : 'none').replace('{{goal}}', () => quoted).replace('{{time}}', `${pad(now.getHours())}:${pad(now.getMinutes())}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  console.log(`runs/${today()}-${slug}.md`);
} else if (cmd === 'check') {
  const named = args.slice(1).filter((a, i, all) => !a.startsWith('--') && !['--root', '--keep'].includes(all[i - 1])).map((f) => f.replace(/^(.*\/)?runs\//, ''));
  const problems = check(named.length ? named : records());
  for (const p of problems) console.log(p);
  console.log(problems.length ? `runs: ${problems.length} problems` : `runs: ${named.length || records().length} records pass`);
  process.exit(problems.length ? 1 : 0);
} else if (cmd === 'used') {
  const keep = findings();
  const stale = opt('--stale');
  if (stale != null && !/^\d+$/.test(stale)) { console.error('--stale needs a number of days'); process.exit(2); }
  const stats = new Map(keep.map((k) => [k, { n: 0, last: null }]));
  const broken = [];
  for (const f of records()) {
    const date = f.slice(0, 10);
    for (const u of uses(readFileSync(join(runsDir, f), 'utf8'), keep)) {
      if (u.error) { broken.push(`${f}: ${u.error}`); continue; }
      const s = stats.get(u.finding); s.n++; if (!s.last || date > s.last) s.last = date;
    }
  }
  const short = (k) => (k.length > 100 ? k.slice(0, 97) + '...' : k);
  if (stale != null) {
    const cut = today(new Date(Date.now() - Number(stale) * 864e5));
    const old = [...stats].filter(([, s]) => !s.last || s.last < cut);
    for (const [k, s] of old) console.log(`unused since ${s.last ?? 'ever'}: ${short(k)}`);
    console.log(`${old.length}/${keep.length} findings not used by any run record in ${stale} days (${records().length} records): a proposal, nothing changed`);
  } else {
    for (const [k, s] of [...stats].sort((a, b) => b[1].n - a[1].n)) console.log(`${s.n} use${s.n === 1 ? '' : 's'}${s.last ? `, last ${s.last}` : ''}: ${short(k)}`);
  }
  for (const b of broken) console.log(`broken use: ${b}`);
  process.exit(broken.length ? 1 : 0);
} else {
  console.error('usage: runs.mjs new <slug> | check [<file>...] | used [--stale <days>]   (--root <dir>, --keep <file>)');
  process.exit(2);
}
