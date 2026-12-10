// Which eval cases a change needs: used by `eval.mjs --since <ref>` and `--list`.
// A case's scope is its "touches" globs when it has them, otherwise the repo files its command names plus every repo
// file those files reference, followed through (derived): imports, new URL(..., import.meta.url), and quoted paths
// such as a test's spawned script or a fixture's tool. A changed file reaches every case whose scope matches it.
// Safety rules, because a skipped case that should have run is a silent pass:
//   1. A case whose scope is empty (it names no repo file and has no "touches") always runs.
//   2. A changed file that no case covers by name runs every case: nothing says what it affects. Only exact files
//      count as cover, and explicit "touches" other than "**"; a folder or wildcard a command happens to name (a
//      syntax check over tools/*.mjs) still runs its case but vouches for no file.
//   3. A change to the cases file or to the runner itself runs every case.
// A case that reads the whole repo (a doc check, a secret scan) says so with "touches": ["**"].
// This is the fast local loop; tools/prepush.sh and CI still run every case.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';

const RUNNER = ['tools/eval.mjs', 'tools/eval-scope.mjs'];

export function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const matches = (globs, file) => globs.some((g) => globToRegex(g).test(file) || (!/[*?]/.test(g) && file.startsWith(g.replace(/\/?$/, '/'))));

// Repo files and folders a command names: tokens that start with a top-level folder or are a top-level file.
export function namedPaths(cmd, root) {
  const top = readdirSync(root).filter((n) => !n.startsWith('.') || n === '.github' || n === '.claude');
  const out = new Set();
  // A path may start bare, with ./ or with $PWD/ (the repo root while evals run); after any other / it is elsewhere.
  for (const m of cmd.matchAll(/(?:(?<=\$PWD"?\/)|(?<![\w$./-]))([\w.-]+(?:\/[\w.*?-]+)*)/g)) {
    const tok = m[1].replace(/^\.\//, '').replace(/[.]+$/, '');
    if (!top.includes(tok.split('/')[0])) continue;
    if (tok === tok.split('/')[0] && !existsSync(join(root, tok))) continue;
    if (/[*?]/.test(tok) || existsSync(join(root, tok))) out.add(tok);
  }
  return [...out];
}

// Every repo file a script references, followed through, so a case on a test also covers the tool the test spawns.
// A quoted path counts when it exists relative to the script's folder or the repo root; a path built at run time
// from parts the script does not spell out is missed, and such a case needs "touches".
const SCRIPT = /\.(mjs|cjs|js|sh|py)$/;
function refClosure(file, root, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  if (!SCRIPT.test(file) || !existsSync(join(root, file))) return seen;
  const src = readFileSync(join(root, file), 'utf8');
  const isFile = (p) => existsSync(join(root, p)) && statSync(join(root, p)).isFile();
  const found = new Set(namedPaths(src, root).filter((p) => !/[*?]/.test(p) && isFile(p)));
  for (const m of src.matchAll(/['"`]((?:\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.(?:mjs|cjs|js|sh|py|json|jsonl|md))['"`]/g)) {
    for (const cand of [normalize(join(dirname(file), m[1])), normalize(m[1])]) {
      if (!cand.startsWith('..') && isFile(cand)) { found.add(cand); break; }
    }
  }
  for (const f of found) refClosure(f, root, seen);
  return seen;
}

// globs decide whether the case runs; cover is what it vouches for under safety rule 2.
export function scopeOf(c, root) {
  if (Array.isArray(c.touches)) return { globs: c.touches, cover: c.touches.filter((g) => g !== '**'), how: 'touches' };
  const globs = new Set(), cover = new Set();
  for (const p of namedPaths(c.cmd ?? '', root)) {
    if (/[*?]/.test(p)) { globs.add(p); continue; }
    if (statSync(join(root, p)).isDirectory()) { globs.add(`${p}/**`); continue; }
    for (const f of refClosure(p, root)) { globs.add(f); cover.add(f); }
  }
  return { globs: [...globs], cover: [...cover], how: 'derived' };
}

export function changedSince(ref, root) {
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' });
  git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  const files = [...git('diff', '--name-only', ref).split('\n'), ...git('ls-files', '--others', '--exclude-standard').split('\n')];
  return [...new Set(files.filter(Boolean))].sort();
}

// Returns, per case, whether it runs and why. casesFile is relative to root or absolute.
export function plan(cases, changed, root, casesFile) {
  const scopes = cases.map((c) => scopeOf(c, root));
  // Both sides through realpath: a cases path given behind a symlink (/var → /private/var) is still this file.
  const real = (f) => { try { return realpathSync(f); } catch { return f; } };
  const casesRel = relative(real(root), real(resolve(root, casesFile)));
  const all = (why) => cases.map((c) => ({ id: c.id, run: true, why }));
  const runner = changed.filter((f) => f === casesRel || RUNNER.includes(f));
  if (runner.length) return { cases: all(`runner or cases changed: ${runner.join(', ')}`), uncovered: [] };
  const uncovered = changed.filter((f) => !scopes.some((s) => s.cover.length && matches(s.cover, f)));
  if (uncovered.length) return { cases: all(`no case covers: ${uncovered.slice(0, 5).join(', ')}${uncovered.length > 5 ? ' …' : ''}`), uncovered };
  return {
    uncovered,
    cases: cases.map((c, i) => {
      const s = scopes[i];
      if (!s.globs.length) return { id: c.id, run: true, why: 'no scope: always runs' };
      const hit = changed.filter((f) => matches(s.globs, f));
      return hit.length ? { id: c.id, run: true, why: `${s.how}: ${hit.slice(0, 3).join(', ')}` } : { id: c.id, run: false, why: 'not touched' };
    }),
  };
}
