#!/usr/bin/env node
// Skill lock: skills taken from outside the project are pinned by hash, so they cannot change silently, and local
// changes to them live apart, in .claude/skill-overrides/<name>.md, so an update from upstream keeps them.
// The lock is .claude/skills.lock.json: per skill its source (text, e.g. a repo URL and ref), a tree hash and one hash
// per file. Fetching is yours (git clone, download): this tool never goes online, it copies from a folder you have.
//   node tools/skill-lock.mjs add <name> <dir> [--source <text>]     copy <dir> to .claude/skills/<name> and lock it
//   node tools/skill-lock.mjs update <name> <dir> [--source <text>]  show what changes, replace, lock again
//   node tools/skill-lock.mjs lock <name> [--source <text>]          lock a skill already in .claude/skills as it is
//   node tools/skill-lock.mjs check [<name>...]                      every locked skill matches; exit 1 with the files
// The hook hooks/skill-gate.mjs refuses a locked skill that changed and hands the model its override.
// A symlink inside a skill is refused (add) or a mismatch (check): a link can point anywhere after the lock.
// Options: --root <dir> (default CLAUDE_PROJECT_DIR, else the current folder).
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LOCK = '.claude/skills.lock.json';
export const SKILLS = '.claude/skills';
export const OVERRIDES = '.claude/skill-overrides';
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export const validName = (n) => typeof n === 'string' && NAME.test(n) && !n.includes('..');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** Every file under dir as { 'rel/path': sha256 }; symlinks and other non-files listed in `odd`. */
export function hashTree(dir) {
  const files = {};
  const odd = [];
  const walk = (d, rel) => {
    for (const e of readdirSync(d).sort()) {
      const p = join(d, e);
      const r = rel ? `${rel}/${e}` : e;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) odd.push(`${r} (symlink)`);
      else if (st.isDirectory()) walk(p, r);
      else if (st.isFile()) files[r] = sha(readFileSync(p));
      else odd.push(`${r} (not a file)`);
    }
  };
  walk(dir, '');
  const tree = sha(Object.keys(files).sort().map((k) => `${k}\0${files[k]}\n`).join(''));
  return { files, odd, tree };
}

export function readLock(root) {
  const f = join(root, LOCK);
  if (!existsSync(f)) return { skills: {} };
  const lock = JSON.parse(readFileSync(f, 'utf8'));
  if (!lock || typeof lock.skills !== 'object' || lock.skills === null || Array.isArray(lock.skills)) throw new Error(`${LOCK}: "skills" is not an object`);
  for (const [name, s] of Object.entries(lock.skills)) {
    if (!validName(name)) throw new Error(`${LOCK}: bad skill name ${JSON.stringify(name)}`);
    if (typeof s?.tree !== 'string' || typeof s?.files !== 'object' || s.files === null) throw new Error(`${LOCK}: skill "${name}" has no tree or files`);
  }
  return lock;
}

function writeLock(root, lock) {
  const f = join(root, LOCK);
  mkdirSync(dirname(f), { recursive: true });
  const sorted = { skills: Object.fromEntries(Object.keys(lock.skills).sort().map((k) => [k, lock.skills[k]])) };
  writeFileSync(`${f}.tmp`, JSON.stringify(sorted, null, 2) + '\n');
  renameSync(`${f}.tmp`, f);
}

/** What differs between a locked entry and the skill on disk: [] when it matches. */
export function drift(root, name, entry) {
  const dir = join(root, SKILLS, name);
  if (!existsSync(dir)) return [`${SKILLS}/${name} is missing`];
  if (lstatSync(dir).isSymbolicLink()) return [`${SKILLS}/${name} is a symlink`];
  const now = hashTree(dir);
  if (now.tree === entry.tree && now.odd.length === 0) return [];
  const out = now.odd.map((o) => `${o}`);
  for (const f of Object.keys(entry.files)) if (!(f in now.files)) out.push(`${f} removed`);
  for (const [f, h] of Object.entries(now.files)) {
    if (!(f in entry.files)) out.push(`${f} added`);
    else if (entry.files[f] !== h) out.push(`${f} changed`);
  }
  return out.length ? out : ['tree hash differs'];
}

/** Changes between two hash maps, for the update report. */
function diffFiles(before, after) {
  const out = [];
  for (const f of Object.keys(before)) if (!(f in after)) out.push(`- ${f}`);
  for (const f of Object.keys(after)) if (!(f in before)) out.push(`+ ${f}`);
  else if (before[f] !== after[f]) out.push(`~ ${f}`);
  return out;
}

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src)) {
    const s = join(src, e);
    const d = join(dst, e);
    if (lstatSync(s).isDirectory()) copyTree(s, d);
    else copyFileSync(s, d);
  }
}

export function main(argv, out = console.log, err = console.error) {
  const args = [...argv];
  const opt = (k) => { const i = args.indexOf(k); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
  const root = resolve(opt('--root') ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
  const source = opt('--source');
  const [cmd, ...rest] = args;
  let lock;
  try { lock = readLock(root); } catch (e) { err(e.message); return 2; }

  if (cmd === 'check') {
    const names = rest.length ? rest : Object.keys(lock.skills);
    let bad = 0;
    for (const n of names) {
      if (!lock.skills[n]) { err(`${n}: not locked`); bad++; continue; }
      const d = drift(root, n, lock.skills[n]);
      if (d.length) { bad++; out(`CHANGED ${n}: ${d.join(', ')}`); } else out(`ok ${n}`);
    }
    out(`${names.length - bad}/${names.length} locked skills match`);
    return bad ? 1 : 0;
  }

  const [name, dir] = rest;
  if (!['add', 'update', 'lock'].includes(cmd) || !validName(name) || (cmd !== 'lock' && !dir)) {
    err('usage: node tools/skill-lock.mjs add|update <name> <dir> [--source <text>] | lock <name> [--source <text>] | check [<name>...]');
    return 2;
  }
  const target = join(root, SKILLS, name);

  if (cmd === 'lock') {
    if (!existsSync(target)) { err(`${SKILLS}/${name} does not exist`); return 2; }
    const t = hashTree(target);
    if (t.odd.length) { err(`refused: ${t.odd.join(', ')}`); return 2; }
    lock.skills[name] = { source: source ?? lock.skills[name]?.source ?? 'local', tree: t.tree, files: t.files, locked: new Date().toISOString() };
    writeLock(root, lock);
    out(`locked ${name} (${Object.keys(t.files).length} files)`);
    return 0;
  }

  const src = resolve(dir);
  if (!existsSync(src) || !lstatSync(src).isDirectory()) { err(`${dir} is not a folder`); return 2; }
  const t = hashTree(src);
  if (t.odd.length) { err(`refused: ${t.odd.join(', ')}; copy real files only`); return 2; }
  if (!('SKILL.md' in t.files)) { err(`${dir} has no SKILL.md`); return 2; }
  if (realpathSync(src) === (existsSync(target) ? realpathSync(target) : '')) { err('source and target are the same folder'); return 2; }

  if (cmd === 'add' && (existsSync(target) || lock.skills[name])) { err(`${name} is already there; use update`); return 2; }
  if (cmd === 'update') {
    if (!lock.skills[name]) { err(`${name} is not locked; use add (or lock it first)`); return 2; }
    const d = drift(root, name, lock.skills[name]);
    if (d.length) { err(`refused: ${SKILLS}/${name} changed since the lock (${d.join(', ')}); move local changes to ${OVERRIDES}/${name}.md first`); return 1; }
    const changes = diffFiles(lock.skills[name].files, t.files);
    out(changes.length ? `update ${name}:\n${changes.join('\n')}` : `update ${name}: no change`);
  }
  const tmp = `${target}.new-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  copyTree(src, tmp);
  rmSync(target, { recursive: true, force: true });
  renameSync(tmp, target);
  lock.skills[name] = { source: source ?? lock.skills[name]?.source ?? src, tree: t.tree, files: t.files, locked: new Date().toISOString() };
  writeLock(root, lock);
  const ov = join(root, OVERRIDES, `${name}.md`);
  out(`${cmd === 'add' ? 'added' : 'updated'} ${name} (${Object.keys(t.files).length} files)${existsSync(ov) ? `; local override ${OVERRIDES}/${name}.md kept` : ''}`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
