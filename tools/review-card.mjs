#!/usr/bin/env node
// Review card: one short page per task, so the owner can review 10-50 tasks in an evening, and a task that is not
// ready never reaches him. The card is built from files and git, never from what the agent says about its work.
//   node tools/review-card.mjs <task-dir> [--repo <dir>] [--base <ref>]
// --repo: the git repo the task changed (default: the cwd). --base: the ref the branch is compared with (default: the
// branch origin/HEAD points to, else main, else master). Writes <task-dir>/REVIEW-CARD.md.
// Ready only when all hold: `flow-check.mjs <task-dir> verify` says PASS; receiptProblem() from tools/verify-run.mjs
// finds the verify receipt valid for the current tree; the branch has at least one commit over the base; no risk
// flag has severity block. The card shows TASK.md's title and Goal, the verdict with every reason, each AC with its
// result and the file it cites (as a relative link), `git diff --stat base...HEAD`, commit subjects and risk flags.
// Risk flags (riskFlags(), deterministic, from the name-status and patch of base...HEAD):
//   warn   lockfile, manifest (package.json), new-dep, dep-range (^ or ~), workflow (.github/workflows),
//          migration, outside-edits (a file outside TASK.md's Edits globs; the task's own folder counts as inside)
//   block  guard-change (hooks/**, tools/** or evals/** not in Edits), test-deleted, focus-skip (.only( or .skip(
//          added in a test file)
// The card holds no absolute home or repo paths and masks key-shaped strings.
// Exit 0 ready for review; 1 not for review (the card says why); 2 bad input (no card written).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { criteria, evidence, globMatch } from './flow-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);

/** TASK.md fields: "# <title>", "Goal: <text>", "Edits: <glob>, <glob>". */
export function taskFields(text) {
  const t = text ?? '';
  const title = t.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? '';
  const goal = t.match(/^Goal:\s*(.+)$/im)?.[1]?.trim() ?? '';
  const edits = (t.match(/^Edits:\s*(.+)$/im)?.[1] ?? '').split(',').map((s) => s.trim().replace(/^`|`$/g, '')).filter(Boolean);
  return { title, goal, edits };
}

const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|uv\.lock)$/;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$/;
const GUARDED = ['hooks/**', 'tools/**', 'evals/**'];
const DEP_BLOCK = /"(dependencies|devDependencies|peerDependencies|optionalDependencies|bundleDependencies)"\s*:\s*\{/;
const NOT_DEP_KEYS = new Set(['name', 'version', 'description', 'main', 'module', 'type', 'license', 'author', 'homepage', 'node', 'npm', 'private']);

/** Patch split per file: { path (new side), lines } from "diff --git" blocks. */
function filesOfPatch(patch) {
  return (patch ?? '').split(/^diff --git /m).slice(1).map((b) => {
    const lines = b.split('\n');
    const plus = lines.find((l) => l.startsWith('+++ '));
    const minus = lines.find((l) => l.startsWith('--- '));
    const strip = (l) => l.slice(4).replace(/^[ab]\//, '').replace(/\t.*$/, '');
    const path = plus && plus !== '+++ /dev/null' ? strip(plus) : minus ? strip(minus) : lines[0].split(' b/').pop();
    return { path, lines };
  });
}

/**
 * Risk flags of a change, a pure function.
 * nameStatus: `git diff --name-status` output; patch: `git diff` output; editsGlobs: the globs the task may change.
 * Returns [{ severity: 'warn'|'block', code, file, msg }], sorted block first.
 */
export function riskFlags(nameStatus, patch, editsGlobs = []) {
  const flags = [];
  const add = (severity, code, file, msg) => flags.push({ severity, code, file, msg });
  const inEdits = (p) => editsGlobs.some((g) => globMatch(g, p));
  for (const line of (nameStatus ?? '').split('\n').filter((l) => l.trim())) {
    const [st, ...paths] = line.split('\t');
    const status = st[0];
    const file = paths[paths.length - 1];
    const touched = status === 'R' ? paths : [file];
    if (LOCKFILES.test(file)) add('warn', 'lockfile', file, 'lockfile changed');
    if (/(^|\/)package\.json$/.test(file)) add('warn', 'manifest', file, 'package.json changed');
    if (/^\.github\/workflows\//.test(file)) add('warn', 'workflow', file, 'CI workflow changed');
    if (/(^|\/)migrations?\/|migration/i.test(file)) add('warn', 'migration', file, 'migration changed');
    if (status === 'D' && TEST_FILE.test(file)) add('block', 'test-deleted', file, 'a test was deleted');
    for (const p of touched) {
      if (inEdits(p)) continue;
      if (GUARDED.some((g) => globMatch(g, p))) add('block', 'guard-change', p, 'guard, tool or eval changed outside Edits');
      else add('warn', 'outside-edits', p, 'outside the task\'s Edits');
    }
  }
  for (const { path, lines } of filesOfPatch(patch)) {
    const added = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++'));
    if (TEST_FILE.test(path)) {
      for (const l of added) if (/\.(only|skip)\(/.test(l)) add('block', 'focus-skip', path, `added ${l.match(/\.(only|skip)\(/)[0]}: ${l.slice(1).trim().slice(0, 60)}`);
    }
    if (/(^|\/)package\.json$/.test(path)) {
      const removed = new Set(lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => l.match(/^-\s*"([^"]+)"\s*:/)?.[1]).filter(Boolean));
      let block = null; // null: unknown in this hunk, true: inside a dependency block, false: elsewhere
      for (const l of lines) {
        if (l.startsWith('@@')) { block = null; continue; }
        const body = l.slice(1);
        if (DEP_BLOCK.test(body)) { block = true; continue; }
        if (/^\s*"[^"]+"\s*:\s*\{/.test(body)) { block = false; continue; }
        if (/^\s*\}/.test(body)) { block = block === true ? false : block; continue; }
        if (!l.startsWith('+') || l.startsWith('+++')) continue;
        const m = body.match(/^\s*"([^"]+)"\s*:\s*"([^"]*)"/);
        if (!m || block === false || (block === null && NOT_DEP_KEYS.has(m[1]))) continue;
        const [, name, range] = m;
        if (!removed.has(name)) add('warn', 'new-dep', path, `new dependency ${name}`);
        if (/^[\^~]/.test(range)) add('warn', 'dep-range', path, `${name} uses the range "${range}": pin an exact version`);
      }
    }
  }
  return flags.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'block' ? -1 : 1));
}

const git = (repo, ...a) => {
  const r = spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : null;
};

export function defaultBase(repo) {
  const head = git(repo, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')?.trim();
  for (const ref of [head, 'main', 'master']) if (ref && git(repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)) return ref;
  return null;
}

/** Key-shaped strings never reach the card. */
export function mask(s) {
  return s
    .replace(/\b(gh[pousr]_|github_pat_|sk-|xox[abpr]-|AKIA|glpat-)[A-Za-z0-9_-]{6,}/g, '$1<masked>')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <masked>')
    .replace(/\b([A-Za-z_]*(?:token|secret|password|passwd|api[_-]?key)[A-Za-z_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=<masked>');
}

/** No absolute repo, task or home path on the card. */
function scrub(s, { repo, task }) {
  let out = s;
  for (const [abs, rel] of [[task, '.'], [repo, '<repo>']]) out = out.split(abs + '/').join(rel + '/').split(abs).join(rel);
  const home = homedir();
  if (home && home !== '/') out = out.split(home).join('~');
  return out.replace(/\/(home|Users)\/[^/\s)`'"]+/g, '~');
}

async function receiptProblemOf(task, repo) {
  let mod;
  try { mod = await import(new URL('./verify-run.mjs', import.meta.url)); } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes('verify-run.mjs')) return 'verify-run tool missing';
    return `verify-run tool failed to load: ${String(e?.message ?? e).split('\n')[0]}`;
  }
  if (typeof mod.receiptProblem !== 'function') return 'verify-run tool has no receiptProblem export';
  try { return (await mod.receiptProblem(task, repo)) ?? null; } catch (e) { return `receipt check crashed: ${String(e?.message ?? e).split('\n')[0]}`; }
}

/** One line about the receipt: commands, exit codes, tree short hash (field names read loosely). */
function receiptLine(task) {
  let r;
  try { r = JSON.parse(readFileSync(join(task, 'log', 'verify-receipt.json'), 'utf8')); } catch { return 'no receipt (log/verify-receipt.json)'; }
  const cmds = (Array.isArray(r.commands) ? r.commands : Array.isArray(r.runs) ? r.runs : []).map((c) => {
    const cmd = typeof c === 'string' ? c : Array.isArray(c.cmd) ? c.cmd.join(' ') : Array.isArray(c.argv) ? c.argv.join(' ') : c.cmd ?? c.command ?? '?';
    const code = typeof c === 'object' ? c.exit ?? c.code ?? c.status : undefined;
    return `\`${String(cmd).slice(0, 80)}\` → ${code ?? '?'}`;
  });
  const tree = String(r.tree ?? r.treeHash ?? r.tree_hash ?? r.treeSha ?? '').slice(0, 7);
  return `${cmds.length ? cmds.join(', ') : 'no commands listed'}${tree ? ` · tree ${tree}` : ''}`;
}

const IMAGE = /\.(png|jpe?g|gif|svg|webp)$/i;
const linkTo = (p) => {
  const rel = isAbsolute(p) ? basename(p) : p;
  const href = rel.split('/').map(encodeURIComponent).join('/');
  return IMAGE.test(rel) ? `![${rel}](${href})` : `[${rel}](${href})`;
};

export async function buildCard(taskArg, { repo: repoArg = process.cwd(), base: baseArg } = {}) {
  const task = resolve(taskArg), repo = resolve(repoArg);
  if (!existsSync(task)) return { exit: 2, error: `no task folder ${taskArg}` };
  const top = git(repo, 'rev-parse', '--show-toplevel')?.trim();
  if (!top) return { exit: 2, error: `${repoArg} is not a git repo` };
  const base = baseArg ?? defaultBase(repo);
  if (!base || !git(repo, 'rev-parse', '--verify', '--quiet', `${base}^{commit}`)) return { exit: 2, error: `base ${base ?? '(origin/HEAD, main, master)'} not found` };

  const reasons = [];
  const taskText = read(join(task, 'TASK.md'));
  if (taskText == null) reasons.push('TASK.md is missing');
  const { title, goal, edits } = taskFields(taskText);
  const key = /^[A-Z][A-Z0-9]*-\d+$/.test(basename(task)) ? basename(task) : '';

  // 1. flow-check verify, run as its own process like any other caller.
  const fc = spawnSync(process.execPath, [join(HERE, 'flow-check.mjs'), task, 'verify'], {
    cwd: dirname(HERE), encoding: 'utf8', env: { ...process.env, FLOW_ROOT: repo },
  });
  const fcVerdict = (fc.stdout ?? '').match(/^verify:\s*(\w+)\s*$/m)?.[1] ?? 'ERROR';
  if (fcVerdict !== 'PASS') {
    reasons.push(`flow-check verify: ${fcVerdict}`);
    for (const l of (fc.stdout ?? '').split('\n')) if (/^(FAIL|INCOMPLETE)\s/.test(l)) reasons.push(`  ${l.replace(/\s+/, ' ')}`);
  }
  // 2. the verify receipt matches the current tree.
  const rp = await receiptProblemOf(task, repo);
  if (rp) reasons.push(`receipt: ${rp}`);
  // 3. at least one commit over the base.
  const range = `${base}...HEAD`;
  const commits = (git(repo, 'log', '--format=%h %s', `${base}..HEAD`) ?? '').split('\n').filter(Boolean);
  if (!commits.length) reasons.push(`no commit over ${base}`);
  // 4. risk flags; the task's own folder is inside its edits.
  const taskRel = relative(realpathSync(top), realpathSync(task));
  const globs = [...edits, ...(taskRel && !taskRel.startsWith('..') ? [`${taskRel}/**`] : [])];
  const flags = riskFlags(git(repo, 'diff', '--name-status', '-M', range) ?? '', git(repo, 'diff', '-M', range) ?? '', globs);
  const blocks = flags.filter((f) => f.severity === 'block');
  if (blocks.length) reasons.push(`${blocks.length} blocking risk flag${blocks.length > 1 ? 's' : ''}: ${[...new Set(blocks.map((f) => f.code))].join(', ')}`);

  const ready = reasons.length === 0;
  const out = [];
  out.push(ready ? 'READY FOR REVIEW' : 'NOT FOR REVIEW', '');
  if (!ready) out.push(...reasons.map((r) => (r.startsWith('  ') ? `  - ${r.trim()}` : `- ${r}`)), '');
  out.push(`# ${[key, title || '(no title)'].filter(Boolean).join(' · ')}`, '', `Goal: ${goal || '(none)'}`, '');
  out.push('| Gate | Result |', '|---|---|');
  out.push(`| flow-check verify | ${fcVerdict} |`);
  out.push(`| receipt | ${rp ? `${rp} · ` : 'valid · '}${receiptLine(task).replace(/\|/g, '\\|')} |`);
  out.push(`| commits over ${base} | ${commits.length} |`);
  out.push(`| risk flags | ${blocks.length} block, ${flags.length - blocks.length} warn |`, '');

  out.push('## Acceptance criteria', '');
  const spec = read(join(task, 'SPEC.md'));
  const ev = evidence(read(join(task, 'EVIDENCE.md')) ?? '');
  const acs = spec ? criteria(spec) : [];
  if (!acs.length) out.push('- none (no SPEC.md criteria)');
  for (const { id, text } of acs) {
    const x = ev[id];
    const cited = x ? [...x.shown, ...x.redgreen] : [];
    out.push(`- **${id}** ${x?.result || 'no result'}${cited.length ? ' · ' + cited.map(linkTo).join(', ') : ''} · ${text.slice(0, 90)}`);
  }
  out.push('');

  out.push(`## Change (${range})`, '');
  const stat = (git(repo, 'diff', '--stat=100', '-M', range) ?? '').split('\n').filter(Boolean);
  if (!stat.length) out.push('- no change');
  else {
    out.push(`**${stat[stat.length - 1].trim()}**`, '', '```');
    out.push(...stat.slice(0, -1).slice(0, 30).map((l) => l.trim()));
    if (stat.length - 1 > 30) out.push(`… ${stat.length - 31} more files`);
    out.push('```');
  }
  out.push('', 'Commits:', ...(commits.length ? commits.slice(0, 20).map((c) => `- ${c}`) : ['- none']), '');

  out.push('## Risk flags', '');
  out.push(...(flags.length ? flags.map((f) => `- ${f.severity === 'block' ? '**BLOCK**' : 'warn'} ${f.code}: \`${f.file}\` · ${f.msg}`) : ['- none']));
  const card = scrub(mask(out.join('\n') + '\n'), { repo, task });
  writeFileSync(join(task, 'REVIEW-CARD.md'), card);
  return { exit: ready ? 0 : 1, ready, reasons, flags, card };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : undefined; };
  const repo = opt('--repo'), base = opt('--base');
  const [dir] = a;
  if (!dir || a.length > 1 || dir.startsWith('--')) {
    console.error('usage: node tools/review-card.mjs <task-dir> [--repo <dir>] [--base <ref>]');
    process.exit(2);
  }
  const r = await buildCard(dir, { repo, base });
  if (r.exit === 2) { console.error(r.error); process.exit(2); }
  console.log(`${r.ready ? 'READY FOR REVIEW' : 'NOT FOR REVIEW'}: ${join(dir, 'REVIEW-CARD.md')}`);
  for (const x of r.reasons) console.log(x.startsWith('  ') ? x : `- ${x}`);
  process.exitCode = r.exit;
}
