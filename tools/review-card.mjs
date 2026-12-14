#!/usr/bin/env node
// Review card: one short page per task, so the owner can review 10-50 tasks in an evening, and a task that is not
// ready never reaches him. The card is built from files and git, never from what the agent says about its work.
//   node tools/review-card.mjs <task-dir> [--repo <dir>] [--base <ref|sha>] [--task <file>] [--verify-args -- <cmd...>]
// --repo: the git repo the task changed (default: the cwd). --base: the ref or sha the branch is compared with (default:
// the branch origin/HEAD points to, else main, else master). --task: the TASK.md to read title, Goal and Edits from
// (default <task-dir>/TASK.md; queue done passes the snapshot frozen at ready, so an agent cannot widen its Edits by
// editing the live file); read with parseTask() from tools/task-file.mjs. --verify-args: the command the trusted caller
// ran; the receipt must then be an 'args' receipt of exactly it (receiptProblem(task, repo, { args })).
// Writes <task-dir>/REVIEW-CARD.md.
// Ready only when all hold: `flow-check.mjs <task-dir> verify` says PASS; receiptProblem() from tools/verify-run.mjs
// finds the verify receipt valid for the current tree; `git status --porcelain` is empty apart from the paths the
// receipt's tree hash leaves out (the task folder, the queue's files: leftOut() in verify-run.mjs), so the receipt's
// tree is HEAD's and the commits are what was verified; the branch has at least one commit over the base; no risk
// flag has severity block. The card shows the title and Goal, the verdict with every reason, each AC with its result
// and the file it cites (as a relative link), `git diff --stat base...HEAD`, commit subjects and risk flags.
// Risk flags (riskFlags(nameStatus, patch, edits, { manifests }), pure, from `git diff --name-status -z` and the patch
// of base...HEAD; names read with core.quotePath=false, so unicode, tabs and quotes in a path are matched as written):
//   warn   lockfile, manifest (package.json), new-dep, dep-range (^ ~ * x latest >= < || or a hyphen range; both sides
//          of each changed package.json parsed with JSON.parse, the patch heuristic only when that fails), workflow
//          (.github/workflows), migration, outside-edits (a file outside the Edits globs; the task folder counts inside)
//   block  guard-change (hooks/**, tools/** or evals/** not in Edits), verify-changed (the repo's ./verify or VERIFY
//          changed, in Edits or not), test-deleted (a test deleted, or renamed or copied to a non-test path),
//          focus-skip (an added `.only (`, `.skip (`, `only: true`, fit( xit( xtest( fdescribe( xdescribe( in any
//          source file; comment lines skipped)
// Test files: tests?/, __tests__/, spec/, e2e/, cypress/, *.test.*, *.spec.*, *.e2e.*, *.cy.*, *_test.go|py, test_*.py.
// The card holds no absolute home or repo paths and masks key-shaped strings (mask()).
// Exit 0 ready for review; 1 not for review (the card says why); 2 bad input (no card written).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { criteria, evidence, globMatch } from './flow-check.mjs';
import { parseTask } from './task-file.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);

const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|uv\.lock)$/;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e|cypress)\/|\.(test|spec|e2e|cy)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$/;
const SOURCE = /\.([cm]?[jt]sx?|py|rb|go|java|kt|rs|php|cs|swift|scala)$/;
// Focused or skipped tests: .only( .skip( (spaces allowed), { only: true }, and the jasmine/jest f-/x- forms.
const FOCUS = /\.(only|skip)\s*\(|\bonly\s*:\s*true\b|(?<![.\w$])(fit|xit|xtest|fdescribe|xdescribe)\s*\(/;
const COMMENT = /^\s*(\/\/|\/\*|\*|#)/;
const VERIFY_FILES = new Set(['verify', 'VERIFY']);
const DEP_KEYS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const GUARDED = ['hooks/**', 'tools/**', 'evals/**'];
const DEP_BLOCK = /"(dependencies|devDependencies|peerDependencies|optionalDependencies|bundleDependencies)"\s*:\s*\{/;
const NOT_DEP_KEYS = new Set(['name', 'version', 'description', 'main', 'module', 'type', 'license', 'author', 'homepage', 'node', 'npm', 'private']);

/** A path as git prints it: "C-quoted" (octal bytes, \\t, \\", \\\\) when it holds special characters. */
export function unquotePath(s) {
  if (!s.startsWith('"')) return s;
  const bytes = [];
  const esc = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (c === '"') break;
    if (c !== '\\') { bytes.push(...Buffer.from(c)); continue; }
    const n = s[++i];
    if (/[0-7]/.test(n)) { bytes.push(parseInt(s.slice(i, i + 3), 8)); i += 2; } else bytes.push(esc[n] ?? n.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}

/** `git diff --name-status` as [{ status, paths }]: the -z form (NUL separated) or the plain one (tab separated lines). */
export function nameStatusEntries(ns) {
  const out = [];
  if ((ns ?? '').includes('\0')) {
    const t = ns.split('\0');
    for (let i = 0; i < t.length;) {
      const st = t[i++];
      if (!st) continue;
      const n = /^[RC]/.test(st) ? 2 : 1;
      out.push({ status: st, paths: t.slice(i, i + n) });
      i += n;
    }
    return out;
  }
  for (const line of (ns ?? '').split('\n').filter((l) => l.trim())) {
    const [st, ...paths] = line.split('\t');
    out.push({ status: st, paths: paths.map(unquotePath) });
  }
  return out;
}

/** Patch split per file: { path (new side), lines } from "diff --git" blocks. */
function filesOfPatch(patch) {
  return (patch ?? '').split(/^diff --git /m).slice(1).map((b) => {
    const lines = b.split('\n');
    const plus = lines.find((l) => l.startsWith('+++ '));
    const minus = lines.find((l) => l.startsWith('--- '));
    const strip = (l) => {
      const x = l.slice(4);
      const p = x.startsWith('"') ? unquotePath(x) : x.replace(/\t.*$/, '');
      return p.replace(/^[ab]\//, '');
    };
    const path = plus && plus !== '+++ /dev/null' ? strip(plus) : minus ? strip(minus) : lines[0].split(' b/').pop();
    return { path, lines };
  });
}

/** A version spec that is a range rather than one exact version. */
export const isRange = (r) => {
  const v = String(r).trim();
  if (/^(npm:|file:|link:|git|github:|https?:|workspace:)/i.test(v)) return false;
  return v === '' || /^[\^~*]|^(latest|next)$/i.test(v) || /[<>]|\|\|| - /.test(v) || /(^|\.)[xX*](\.|$)/.test(v);
};

/** Dependencies of a parsed package.json: Map name -> spec, over every dependency block. */
function depsOf(pkg) {
  const m = new Map();
  for (const k of DEP_KEYS) {
    const block = pkg?.[k];
    if (block && typeof block === 'object' && !Array.isArray(block)) for (const [n, v] of Object.entries(block)) m.set(n, String(v));
  }
  return m;
}

/** package.json flags from both sides parsed; null when a side does not parse (the caller falls back to the patch). */
function manifestFlags(m) {
  if (!m || m.head == null) return m && m.head == null && m.base != null ? [] : null;
  let base, head;
  try { head = JSON.parse(m.head); base = m.base == null ? {} : JSON.parse(m.base); } catch { return null; }
  const was = depsOf(base), out = [];
  for (const [name, range] of depsOf(head)) {
    if (!was.has(name)) out.push(['new-dep', `new dependency ${name}`]);
    if (was.get(name) !== range && isRange(range)) out.push(['dep-range', `${name} uses the range "${range}": pin an exact version`]);
  }
  return out;
}

/** The old patch heuristic for a package.json that does not parse. */
function manifestPatchFlags(lines) {
  const out = [];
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
    if (!removed.has(name)) out.push(['new-dep', `new dependency ${name}`]);
    if (isRange(range)) out.push(['dep-range', `${name} uses the range "${range}": pin an exact version`]);
  }
  return out;
}

/**
 * Risk flags of a change, a pure function.
 * nameStatus: `git diff --name-status` output, -z (NUL separated) or plain; patch: `git diff` output; editsGlobs: the
 * globs the task may change; manifests: { [package.json path]: { base, head } } file texts (null: no such file).
 * Returns [{ severity: 'warn'|'block', code, file, msg }], sorted block first.
 */
export function riskFlags(nameStatus, patch, editsGlobs = [], { manifests = {} } = {}) {
  const flags = [];
  const add = (severity, code, file, msg) => flags.push({ severity, code, file, msg });
  const inEdits = (p) => editsGlobs.some((g) => globMatch(g, p));
  for (const { status: st, paths } of nameStatusEntries(nameStatus)) {
    const status = st[0];
    const file = paths[paths.length - 1];
    const touched = status === 'R' ? paths : [file];
    if (LOCKFILES.test(file)) add('warn', 'lockfile', file, 'lockfile changed');
    if (/(^|\/)package\.json$/.test(file)) add('warn', 'manifest', file, 'package.json changed');
    if (/^\.github\/workflows\//.test(file)) add('warn', 'workflow', file, 'CI workflow changed');
    if (/(^|\/)migrations?\/|migration/i.test(file)) add('warn', 'migration', file, 'migration changed');
    if (status === 'D' && TEST_FILE.test(file)) add('block', 'test-deleted', file, 'a test was deleted');
    if ((status === 'R' || status === 'C') && TEST_FILE.test(paths[0]) && !TEST_FILE.test(file)) {
      add('block', 'test-deleted', paths[0], `a test was ${status === 'R' ? 'renamed' : 'copied'} to a non-test path: ${file}`);
    }
    for (const p of touched) {
      if (VERIFY_FILES.has(p)) add('block', 'verify-changed', p, 'the repo\'s verify script changed: the receipt would check itself');
      if (inEdits(p)) continue;
      if (GUARDED.some((g) => globMatch(g, p))) add('block', 'guard-change', p, 'guard, tool or eval changed outside Edits');
      else add('warn', 'outside-edits', p, 'outside the task\'s Edits');
    }
  }
  for (const { path, lines } of filesOfPatch(patch)) {
    const added = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++'));
    if (SOURCE.test(path) || TEST_FILE.test(path)) {
      for (const l of added) {
        const m = !COMMENT.test(l.slice(1)) && l.match(FOCUS);
        if (m) add('block', 'focus-skip', path, `added ${m[0].replace(/\s+/g, '')}: ${l.slice(1).trim().slice(0, 60)}`);
      }
    }
    if (/(^|\/)package\.json$/.test(path)) {
      for (const [code, msg] of manifestFlags(manifests[path]) ?? manifestPatchFlags(lines)) add('warn', code, path, msg);
    }
  }
  return flags.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'block' ? -1 : 1));
}

const git = (repo, ...a) => {
  const r = spawnSync('git', ['-C', repo, '-c', 'core.quotePath=false', ...a], { encoding: 'utf8', maxBuffer: 64 << 20 });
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
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza<masked>')
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g, 'eyJ<masked>')
    .replace(/\b([A-Za-z_]*(?:token|secret|password|passwd|api[_-]?key)[A-Za-z_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=<masked>')
    // --token X, --api-key=X
    .replace(/(--[A-Za-z-]*(?:token|secret|password|passwd|api-?key)[A-Za-z-]*)(\s+)(?!<masked>)("[^"]*"|'[^']*'|[^\s-]\S*)/gi, '$1$2<masked>')
    // "apiKey": "...", 'token': '...'
    .replace(/(["'][A-Za-z_-]*(?:token|secret|password|passwd|api[_-]?key)[A-Za-z_-]*["']\s*:\s*)("[^"]*"|'[^']*')/gi, '$1"<masked>"')
    // PASSWORD: x, API_KEY: x (an upper-case key, as in YAML or env files)
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY)[A-Z0-9_]*)(\s*:\s*)(?!<masked>)(\S+)/g, '$1$2<masked>');
}

/** No absolute repo, task or home path on the card. */
function scrub(s, { repo, task }) {
  let out = s;
  for (const [abs, rel] of [[task, '.'], [repo, '<repo>']]) out = out.split(abs + '/').join(rel + '/').split(abs).join(rel);
  const home = homedir();
  if (home && home !== '/') out = out.split(home).join('~');
  return out.replace(/\/(home|Users)\/[^/\s)`'"]+/g, '~');
}

async function verifyRunModule() {
  let mod;
  try { mod = await import(new URL('./verify-run.mjs', import.meta.url)); } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes('verify-run.mjs')) return 'verify-run tool missing';
    return `verify-run tool failed to load: ${String(e?.message ?? e).split('\n')[0]}`;
  }
  if (typeof mod.receiptProblem !== 'function' || typeof mod.leftOut !== 'function') return 'verify-run tool lacks receiptProblem or leftOut';
  return mod;
}

async function receiptProblemOf(mod, task, repo, args) {
  if (typeof mod === 'string') return mod;
  try { return (await mod.receiptProblem(task, repo, args ? { args } : {})) ?? null; } catch (e) { return `receipt check crashed: ${String(e?.message ?? e).split('\n')[0]}`; }
}

/** Paths with uncommitted changes (staged, unstaged or untracked), apart from what the receipt's tree hash leaves out. */
function dirtyPaths(mod, task, top) {
  if (typeof mod === 'string') return null;
  const excludes = mod.leftOut(task, top).map((p) => p.replace(':(top,', ':(top,exclude,'));
  const out = git(top, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ':(top)', ...excludes);
  if (out == null) return ['(git status failed)'];
  const t = out.split('\0'), paths = [];
  for (let i = 0; i < t.length; i++) {
    if (!t[i]) continue;
    paths.push(t[i].slice(3));
    if (/^[RC]/.test(t[i])) i++; // the rename's source follows
  }
  return paths;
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

export async function buildCard(taskArg, { repo: repoArg = process.cwd(), base: baseArg, task: taskFile, verifyArgs } = {}) {
  const task = resolve(taskArg), repo = resolve(repoArg);
  if (!existsSync(task)) return { exit: 2, error: `no task folder ${taskArg}` };
  if (taskFile != null && !existsSync(taskFile)) return { exit: 2, error: `no task file ${taskFile}` };
  if (verifyArgs != null && !verifyArgs.length) return { exit: 2, error: '--verify-args needs a command after --' };
  const top = git(repo, 'rev-parse', '--show-toplevel')?.trim();
  if (!top) return { exit: 2, error: `${repoArg} is not a git repo` };
  const base = baseArg ?? defaultBase(repo);
  if (!base || !git(repo, 'rev-parse', '--verify', '--quiet', `${base}^{commit}`)) return { exit: 2, error: `base ${base ?? '(origin/HEAD, main, master)'} not found` };

  const reasons = [];
  const taskText = read(taskFile != null ? resolve(taskFile) : join(task, 'TASK.md'));
  if (taskText == null) reasons.push('TASK.md is missing');
  const { title, goal, edits } = parseTask(taskText ?? '');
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
  const vr = await verifyRunModule();
  const rp = await receiptProblemOf(vr, task, repo, verifyArgs);
  if (rp) reasons.push(`receipt: ${rp}`);
  // 2b. nothing uncommitted outside the task folder: then the receipt's tree is HEAD's, so the commits are what ran.
  const dirty = dirtyPaths(vr, task, realpathSync(top));
  if (dirty?.length) reasons.push(`uncommitted changes: ${dirty.length} file${dirty.length > 1 ? 's' : ''} (${dirty.slice(0, 3).join(', ')}${dirty.length > 3 ? ', …' : ''}): commit them or drop them`);
  // 3. at least one commit over the base.
  const range = `${base}...HEAD`;
  const commits = (git(repo, 'log', '--format=%h %s', `${base}..HEAD`) ?? '').split('\n').filter(Boolean);
  if (!commits.length) reasons.push(`no commit over ${base}`);
  // 4. risk flags; the task's own folder is inside its edits.
  const taskRel = relative(realpathSync(top), realpathSync(task));
  const globs = [...edits, ...(taskRel && !taskRel.startsWith('..') ? [`${taskRel}/**`] : [])];
  const ns = git(repo, 'diff', '--name-status', '-z', '-M', range) ?? '';
  const mergeBase = git(repo, 'merge-base', base, 'HEAD')?.trim();
  const manifests = {};
  for (const { paths } of nameStatusEntries(ns)) {
    const file = paths[paths.length - 1];
    if (!/(^|\/)package\.json$/.test(file)) continue;
    manifests[file] = { base: mergeBase ? git(repo, 'show', `${mergeBase}:${paths[0]}`) : null, head: git(repo, 'show', `HEAD:${file}`) };
  }
  const flags = riskFlags(ns, git(repo, 'diff', '-M', range) ?? '', globs, { manifests });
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
  out.push(`| uncommitted changes | ${dirty == null ? 'not checked' : dirty.length} |`);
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
  const usage = 'usage: node tools/review-card.mjs <task-dir> [--repo <dir>] [--base <ref|sha>] [--task <file>] [--verify-args -- <cmd...>]';
  const all = process.argv.slice(2);
  const dd = all.indexOf('--');
  const a = dd >= 0 ? all.slice(0, dd) : all;
  const cmd = dd >= 0 ? all.slice(dd + 1) : null;
  const opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : undefined; };
  const repo = opt('--repo'), base = opt('--base'), taskFile = opt('--task');
  const vi = a.indexOf('--verify-args');
  if (vi >= 0) a.splice(vi, 1);
  const [dir] = a;
  if (!dir || a.length > 1 || dir.startsWith('--') || (vi >= 0) !== (cmd != null) || (cmd && !cmd.length)) {
    console.error(usage);
    process.exit(2);
  }
  const r = await buildCard(dir, { repo, base, task: taskFile, verifyArgs: cmd ?? undefined });
  if (r.exit === 2) { console.error(r.error); process.exit(2); }
  console.log(`${r.ready ? 'READY FOR REVIEW' : 'NOT FOR REVIEW'}: ${join(dir, 'REVIEW-CARD.md')}`);
  for (const x of r.reasons) console.log(x.startsWith('  ') ? x : `- ${x}`);
  process.exitCode = r.exit;
}
