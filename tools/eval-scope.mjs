// Which eval cases a change needs: used by `eval.mjs --since <ref>` and `--list`.
// A case's scope is its "touches" globs when it has them, otherwise the repo files its command names plus their
// relative imports (derived). A changed file reaches every case whose scope matches it.
// Safety rules, because a skipped case that should have run is a silent pass:
//   1. A case whose scope is empty (it names no repo file and has no "touches") always runs.
//   2. A changed file that no narrow case covers runs every case: nothing says what it affects (a "**" case
//      covers everything, so it does not count here).
//   3. A change to the cases file or to the runner itself runs every case.
// A case that reads the whole repo (a doc check, a secret scan) says so with "touches": ["**"].
// This is the fast local loop; tools/prepush.sh and CI still run every case.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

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

// Relative imports of a .mjs/.js file, followed through, so a case on a tool also covers the modules it loads.
function importClosure(file, root, seen = new Set()) {
  if (seen.has(file) || !/\.(mjs|js)$/.test(file) || !existsSync(join(root, file))) return seen;
  seen.add(file);
  const src = readFileSync(join(root, file), 'utf8');
  for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    importClosure(normalize(join(dirname(file), m[1])), root, seen);
  }
  return seen;
}

export function scopeOf(c, root) {
  if (Array.isArray(c.touches)) return { globs: c.touches, how: 'touches' };
  const globs = new Set();
  for (const p of namedPaths(c.cmd ?? '', root)) {
    const isDir = !/[*?]/.test(p) && statSync(join(root, p)).isDirectory();
    if (isDir) globs.add(`${p}/**`);
    else if (/[*?]/.test(p)) globs.add(p);
    else for (const f of importClosure(p, root)) globs.add(f);
    globs.add(p);
  }
  return { globs: [...globs], how: 'derived' };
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
  const casesRel = relative(root, join(root, casesFile));
  const all = (why) => cases.map((c) => ({ id: c.id, run: true, why }));
  const runner = changed.filter((f) => f === casesRel || RUNNER.includes(f));
  if (runner.length) return { cases: all(`runner or cases changed: ${runner.join(', ')}`), uncovered: [] };
  // A whole-repo case ("**") covers every file by definition, so it says nothing about what a file affects.
  const narrow = scopes.filter((s) => s.globs.length && !s.globs.includes('**'));
  const uncovered = changed.filter((f) => !narrow.some((s) => matches(s.globs, f)));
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
