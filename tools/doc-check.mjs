#!/usr/bin/env node
// Docs that agents read stay small and true. Two checks, both cheap enough for every commit:
//  budget  Instruction files load into every session, so their size is a cost paid each time: CLAUDE.md files over
//          --max-words (default 600) fail, and so does a skill whose description (loaded at start) is over
//          --max-description characters (default 400). A rule that needs more words belongs in code or an eval.
//  links   A path a doc names must exist: backticked repo paths (`tools/eval.mjs`, `skills/task-flow/`) and relative
//          Markdown links. A moved file otherwise leaves an agent following a dead pointer. Only paths under the
//          repo's own top-level folders are checked; placeholders (<id>, *, $VAR, ~) and install-time paths
//          (log/, tasks/, jobs/, .claude/skills/) are skipped, and so are paths git ignores (generated after a run).
//   node tools/doc-check.mjs [--root <repo>] [--max-words 600] [--max-description 400]
// exit 0 when both pass, 1 when a check fails, 2 on bad input.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'log', 'tasks', 'jobs', 'fixtures']);

/** Markdown files under root, skipping working data and fixtures. */
export function markdown(root, dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : markdown(root, p);
    return e.isFile() && e.name.endsWith('.md') ? [p] : [];
  });
}

const words = (s) => (s.match(/\S+/g) ?? []).length;

export function budget(root, { maxWords = 600, maxDescription = 400 } = {}) {
  const out = [];
  for (const f of markdown(root)) {
    const rel = relative(root, f);
    if (/(^|\/)CLAUDE\.md$/.test(rel)) {
      const n = words(readFileSync(f, 'utf8'));
      out.push({ ok: n <= maxWords, msg: `${rel}: ${n} words${n > maxWords ? `, over ${maxWords}: move a rule into code or an eval, or drop one` : ''}` });
    }
    if (/(^|\/)SKILL\.md$/.test(rel)) {
      const fm = readFileSync(f, 'utf8').match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
      const d = fm.match(/^description:\s*(.*)$/m)?.[1]?.trim() ?? '';
      out.push({ ok: d.length > 0 && d.length <= maxDescription, msg: `${rel}: description ${d.length} characters${d.length > maxDescription ? `, over ${maxDescription}` : d ? '' : ', missing'}` });
    }
  }
  return out;
}

/** Repo paths a doc names: backticked paths whose first folder is a top-level folder of the repo, and relative links. */
export function pointers(text, tops) {
  const found = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    for (const tok of m[1].split(/\s+/)) {
      const t = tok.replace(/[),.;:]+$/, '');
      if (!t.includes('/') || /[<>*?{}$~|]|^-|:\/\/|^\/|\.\.\//.test(t)) continue;
      if (!tops.has(t.split('/')[0]) || /^\.claude\/skills\//.test(t)) continue;
      found.push({ path: t.replace(/\/$/, ''), from: 'code' });
    }
  }
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const t = m[1].split('#')[0];
    if (!t || /^[a-z]+:/i.test(t) || /[<>*{}$]/.test(t)) continue;
    found.push({ path: t, from: 'link' });
  }
  return found;
}

export function links(root) {
  const tops = new Set(readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name)).map((e) => e.name));
  const out = [];
  for (const f of markdown(root)) {
    const rel = relative(root, f);
    for (const p of pointers(readFileSync(f, 'utf8'), tops)) {
      const target = p.from === 'link' ? resolve(dirname(f), p.path) : resolve(root, p.path);
      if (relative(root, target).startsWith('..')) continue; // a link out of the repo (a forge page such as ../../issues)
      // A path git ignores is generated (a report, a log): it exists after a run, not in a fresh clone, so it is not checked.
      if (spawnSync('git', ['-C', root, 'check-ignore', '-q', relative(root, target)]).status === 0) continue;
      if (!existsSync(target)) out.push({ ok: false, msg: `${rel}: names ${p.path}, which does not exist` });
    }
  }
  if (!out.length) out.push({ ok: true, msg: 'every path the docs name exists' });
  return out;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const opt = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : d; };
  const root = resolve(opt('--root', process.cwd()));
  if (!existsSync(root) || !statSync(root).isDirectory()) { console.log(`no folder ${root}`); process.exit(2); }
  const lines = [...budget(root, { maxWords: Number(opt('--max-words', 600)), maxDescription: Number(opt('--max-description', 400)) }), ...links(root)];
  for (const l of lines) console.log(`${l.ok ? 'PASS' : 'FAIL'} ${l.msg}`);
  const bad = lines.filter((l) => !l.ok).length;
  console.log(bad ? `doc-check: ${bad} failed` : 'doc-check: all pass');
  process.exitCode = bad ? 1 : 0;
}
