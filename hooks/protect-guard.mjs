#!/usr/bin/env node
// PreToolUse hook (Edit, Write, MultiEdit, NotebookEdit, Bash): the guards protect themselves. A file tool or a shell
// write (> >> tee, sed -i, perl -i, cp, mv, rm, chmod, ln, truncate, touch, dd of=, git rm/mv/checkout/restore,
// find -delete, python -c / node -e that write files) aimed at a protected path is refused, because an agent that can
// edit its own guard, its evals or the approval log has no guard at all.
// Protected, relative to the project (CLAUDE_PROJECT_DIR, else the call's cwd) and to the harness this file is in:
//   hooks/**, .claude/settings*.json, .claude/skills/<harness skills>/**, .claude/hooks/**, .claude/agents/**, .mcp.json,
//   evals/**, the checker scripts (tools/eval.mjs, approve.mjs, outbox.mjs, policy.mjs, flow-check.mjs, task-file.mjs, queue.mjs, verify-run.mjs,
//   review-card.mjs, …, factory/sealed.mjs, two-keys.mjs, workers/phone/decide.sh), policy tables (templates/policy.json,
//   policy.json, .claude/policy.json), log/approvals.jsonl, log/autonomy.jsonl, log/flow-active, log/agent-feed/queue-*.jsonl,
//   log/recheck-stop/**, log/runs-stop/**, the skill lock and overrides (.claude/skills.lock.json, .claude/skill-overrides/**),
//   the ticket claims (log/claims.json) and runner table (runner.json, .claude/runner.json, templates/runner.json),
//   any .boundary or .progress.json, the task queue's state (tasks/*/STATUS,
//   tasks/*/REVIEW.md, log/queue.jsonl, log/queue/** with the frozen task copies log/queue/tasks/*.md: only
//   tools/queue.mjs writes them), the review card and verify receipt (tasks/*/REVIEW-CARD.md, tasks/*/log/verify-*: only
//   review-card.mjs and verify-run.mjs write them); in the home folder: ~/.sealed/** and ~/.claude/settings*.json.
//   When the project is a linked git worktree (an agent started in .worktrees/<KEY> by tools/queue.mjs), the main
//   checkout it belongs to (the common git dir's parent when it is named .git, else its core.worktree, as queue.mjs
//   finds it) is protected the same way, because the queue state lives there.
// The tools themselves are not hooked: an agent may run `node tools/queue.mjs done`, which writes STATUS, the card and
// the log. This hook alone does not stop an agent from accepting its own work or writing the human's note through the
// tool: queue.mjs does, because accept, rework and block (and ready from rework or blocked) refuse without a person at
// a terminal typing the KEY, and done runs verify and the card itself.
// Deleting, moving or chmod-ing a folder that holds one of them (rm -rf log, mv hooks x, rm -rf .) is refused too.
// Paths are compared after symlinks are followed, dangling ones included (a link made now to hooks/new.mjs counts).
// Shell detection is best effort: a write hidden in a script file or built at run time is not seen.
// Maintainer switch: HARNESS_MAINTAINER=1 in the environment Claude Code was started with (your shell, or "env" in
// .claude/settings.local.json, which is itself protected) turns this hook off, so a human can maintain the harness.
// An agent cannot set it: the variable is read from the hook's own environment, not from the command.
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_COMMAND, SUB, command, lex } from './outward-guard.mjs';

const SKILLS = '{gated-contract,decision-record,task-flow}';
const IN_PROJECT = [
  'hooks', 'hooks/**', '.claude/settings*.json', `.claude/skills/${SKILLS}/**`, '.claude/hooks/**', '.claude/agents/**', '.mcp.json',
  'evals', 'evals/**', 'templates/policy.json', 'policy.json', '.claude/policy.json',
  'log/approvals.jsonl', 'log/autonomy.jsonl', 'log/flow-active', 'log/agent-feed/queue-*.jsonl', 'log/recheck-stop', 'log/recheck-stop/**', 'log/runs-stop', 'log/runs-stop/**',
  '.claude/skills.lock.json', '.claude/skill-overrides', '.claude/skill-overrides/**', 'log/claims.json', 'log/claims.json.lock', 'log/claims.json.lock/**',
  'runner.json', '.claude/runner.json', 'templates/runner.json',
  'tasks/*/STATUS', 'tasks/*/REVIEW.md', 'tasks/*/REVIEW-CARD.md', 'tasks/*/log/verify-*', 'log/queue.jsonl', 'log/queue', 'log/queue/**',
  '**/.boundary', '**/.progress.json',
  // The checkers the guards and gates trust: an agent that rewrites eval.mjs or approve.mjs passes every check.
  ...['eval', 'eval-scope', 'approve', 'outbox', 'policy', 'flow-check', 'task-file', 'mutate', 'redgreen', 'bound-fetch', 'evidence-check', 'records-check', 'doc-check', 'queue', 'verify-run', 'review-card', 'skill-lock', 'claim'].map((t) => `tools/${t}.mjs`),
  'factory/sealed.mjs', 'factory/two-keys.mjs', 'workers/phone/decide.sh', 'tools/prepush.sh',
];
const IN_HOME = ['.sealed', '.sealed/**', '.claude/settings*.json'];
// Folders and files whose parent folders may not be deleted, moved or chmod-ed as a whole.
const ANCHORS_PROJECT = ['hooks', '.claude/settings.json', '.claude/skills', 'evals', 'templates/policy.json', 'log/approvals.jsonl', 'log/flow-active', 'log/recheck-stop', 'log/runs-stop', 'log/queue.jsonl', 'log/queue', '.claude/skills.lock.json', '.claude/skill-overrides', 'log/claims.json'];
const ANCHORS_HOME = ['.sealed', '.claude/settings.json'];

/** A path glob as a RegExp: ** crosses folders, * and ? stay inside one, {a,b} picks one. */
export function globRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { const j = glob.indexOf('}', i); re += `(?:${glob.slice(i + 1, j).split(',').map((s) => s.replace(/[.+^$|()[\]\\]/g, '\\$&')).join('|')})`; i = j; }
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Real path of a file that may not exist yet, following symlinks even when they dangle. */
export function real(p, hops = 0) {
  try { return realpathSync(p); } catch {}
  try { if (hops < 40 && lstatSync(p).isSymbolicLink()) return real(resolve(dirname(p), readlinkSync(p)), hops + 1); } catch {}
  const up = dirname(p);
  return up === p ? p : join(real(up, hops), basename(p));
}

const inside = (base, p) => { const r = relative(base, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)) ? r.split(sep).join('/') : null; };

/** Bases to protect: the project and the harness this hook belongs to, as given and as real paths. */
export function bases(project) {
  const harness = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const home = process.env.HOME || homedir();
  const uniq = (xs) => [...new Set(xs)];
  const main = [project, harness].map(mainCheckout).filter(Boolean);
  return { roots: uniq([project, real(project), harness, real(harness), ...main, ...main.map((m) => real(m))]), homes: uniq([home, real(home)]) };
}

/** The main checkout of a linked git worktree (its .git is a file "gitdir: <git dir>"), else null: an agent started in
 * .worktrees/<KEY> must not reach the queue state or the checkers of the repo it came from. The main checkout is the
 * common git dir's parent when that is named .git, else the common dir's core.worktree (a submodule's .git/modules/x);
 * with neither (a bare repo, --separate-git-dir) it is not known and only the project itself is protected. */
export function mainCheckout(dir) {
  try {
    const gitdir = readFileSync(join(dir, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!gitdir) return null;
    const g = resolve(dir, gitdir);
    let common = g;
    try { common = resolve(g, readFileSync(join(g, 'commondir'), 'utf8').trim()); } catch {}
    if (basename(common) === '.git') return dirname(common);
    const wt = coreWorktree(common);
    return wt ? resolve(common, wt) : null;
  } catch { return null; }
}

/** core.worktree from <git dir>/config, or null. */
function coreWorktree(gitDir) {
  let section = '';
  for (const line of readFileSync(join(gitDir, 'config'), 'utf8').split('\n')) {
    const s = line.match(/^\s*\[\s*([^\]\s]+)[^\]]*\]/);
    if (s) { section = s[1].toLowerCase(); continue; }
    const m = section === 'core' && line.match(/^\s*worktree\s*=\s*(.*?)\s*$/i);
    if (m) return m[1].replace(/^"(.*)"$/, '$1') || null;
  }
  return null;
}

// CI definitions run with the repository's secrets: an agent's edit there is the shortest way from a prompt to a deploy
// key. Not refused (changing CI is normal work), but every edit asks the human.
const ASK_IN_PROJECT = ['.github/workflows', '.github/workflows/**', '.github/actions/**', '.gitlab-ci.yml', '.circleci/**', '.buildkite/**', 'Jenkinsfile', 'azure-pipelines.yml', '.forgejo/workflows/**', '.gitea/workflows/**'];

/** The CI path `p` is, or null. */
export function askWhy(p, b) {
  for (const cand of new Set([p, real(p)])) for (const root of b.roots) {
    const rel = inside(root, cand);
    if (rel && ASK_IN_PROJECT.some((g) => globRe(g).test(rel))) return rel;
  }
  return null;
}

/** The protected path `p` is or (with destructive) holds, or null. */
export function protectedWhy(p, b, destructive = false) {
  for (const cand of new Set([p, real(p)])) {
    for (const [list, anchors, roots] of [[IN_PROJECT, ANCHORS_PROJECT, b.roots], [IN_HOME, ANCHORS_HOME, b.homes]]) {
      for (const root of roots) {
        const rel = inside(root, cand);
        if (rel === null) continue;
        if (rel && list.some((g) => globRe(g).test(rel))) return rel;
        if (destructive) {
          const holds = anchors.find((a) => rel === '' || a === rel || a.startsWith(rel + '/'));
          if (holds) return `${rel || '.'} (holds ${holds})`;
        }
      }
      if (destructive) for (const root of roots) if (inside(cand, root) !== null) return `${cand} (holds ${root})`;
    }
  }
  return null;
}

/** Expands * ? in a path against the disk (best effort, capped); a pattern that matches nothing stays as written. */
function expand(abs) {
  if (!/[*?[]/.test(abs)) return [abs];
  const parts = abs.split('/');
  let found = [parts[0] || '/'];
  for (const part of parts.slice(1)) {
    if (!part) continue;
    if (!/[*?[]/.test(part)) { found = found.map((f) => join(f, part)); continue; }
    const re = globRe(part.replace(/\[[^\]]*\]/g, '?'));
    found = found.flatMap((f) => { try { return readdirSync(f).filter((e) => re.test(e)).map((e) => join(f, e)); } catch { return []; } }).slice(0, 2000);
  }
  return found.length ? [abs, ...found] : [abs];
}

const WRITE_CODE = /writeFile|appendFile|createWriteStream|openSync|\bopen\s*[(]|unlink|rmSync|rmdir|\brm\s*[(]|rename|copyFile|cpSync|chmod|symlink|truncate|write_text|write_bytes|shutil|os\.remove|File\.write|IO\.write/;
const INTERPRETERS = /^(python[\d.]*|node|nodejs|deno|bun|ruby|perl|php|lua)$/;

/** Paths a shell command writes, best effort: [{ path, destructive }]. Unresolvable targets ($F from mktemp) are skipped. */
export function shellWrites(cmd, cwd, env = process.env) {
  const out = [];
  const vars = { HOME: env.HOME || homedir(), CLAUDE_PROJECT_DIR: env.CLAUDE_PROJECT_DIR || cwd, PWD: cwd };
  const expandWord = (w) => {
    if (w.includes(SUB)) return null;
    let s = w.replace(/^~(?=\/|$)/, vars.HOME);
    let ok = true;
    s = s.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (_, k) => { if (typeof vars[k] === 'string') return vars[k]; ok = false; return ''; });
    return ok ? s : null;
  };
  const visit = (src, depth) => {
    if (depth > 8 || typeof src !== 'string') return;
    const { segs, subs, ariths } = lex(src);
    const onSeg = (words, redirs, bodies) => {
      for (const w of words) { const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w); if (!m) break; vars[m[1]] = m[2].includes(SUB) ? undefined : expandWord(m[2]) ?? undefined; }
      const add = (w, destructive = false) => { const e = expandWord(w); if (e !== null && e !== '') for (const p of expand(resolve(cwd, e))) out.push({ path: p, destructive }); };
      for (const r of redirs) if (/^(>|>>|>\||<>|>&)$/.test(r.op) && !/^(\d+|-)$/.test(r.target) && r.target !== '/dev/null') add(r.target);
      const w = command(words);
      const prog = basename(w[0] ?? '');
      const args = w.slice(1);
      const ops = args.filter((a) => !a.startsWith('-'));
      const dest = (destructive) => {
        const t = args.findIndex((a) => a === '-t' || a === '--target-directory');
        const target = t >= 0 ? args[t + 1] : ops.at(-1);
        if (target === undefined) return;
        add(target, destructive);
        for (const s of ops) if (s !== target) { add(join(target, basename(s)), destructive); if (destructive) add(s, true); }
      };
      if (prog === 'cd' && ops[0]) { const e = expandWord(ops[0]); if (e) cwd = resolve(cwd, e); }
      else if (prog === 'tee' || prog === 'truncate' || prog === 'touch' || prog === 'mkdir' || prog === 'mkfifo') ops.forEach((a) => add(a));
      else if (/^(rm|rmdir|unlink|shred|srm|trash|chmod|chown|chgrp|chflags|chattr|xattr|setfacl)$/.test(prog)) ops.forEach((a) => add(a, true));
      else if (prog === 'mv') dest(true);
      else if (/^(cp|install|ln|rsync|ditto)$/.test(prog)) dest(prog === 'rsync' && args.some((a) => a.startsWith('--delete')));
      else if (prog === 'dd') args.filter((a) => a.startsWith('of=')).forEach((a) => add(a.slice(3)));
      else if (/^g?sed$|^perl$/.test(prog) && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) ops.forEach((a) => add(a));
      else if (/^g?awk$/.test(prog) && args.includes('inplace')) ops.forEach((a) => add(a));
      else if (prog === 'git' && /^(rm|mv)$/.test(ops[0] ?? '')) ops.slice(1).forEach((a) => add(a, true));
      else if (prog === 'git' && /^(checkout|restore)$/.test(ops[0] ?? '')) ops.slice(1).forEach((a) => add(a));
      else if (prog === 'git' && ops[0] === 'clean' && args.some((a) => /^-[a-zA-Z]*[xX]/.test(a))) add('.', true);
      else if (prog === 'find' && args.some((a) => /^-(delete|exec|execdir|ok)$/.test(a))) {
        const x = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
        if (args.includes('-delete')) args.slice(0, args.findIndex((a) => a.startsWith('-') || a === '(' || a === '!')).forEach((a) => add(a, true));
        if (x >= 0) {
          const end = args.findIndex((a, k) => k > x && (a === ';' || a === '+'));
          const starts = args.slice(0, args.findIndex((a) => a.startsWith('-')));
          onSeg(args.slice(x + 1, end < 0 ? undefined : end).map((a) => (a === '{}' ? starts[0] ?? '.' : a)), [], []);
        }
      }
      else if (/^(sh|bash|zsh|dash|ksh)$/.test(prog)) { const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)); if (c >= 0) visit(args[c + 1], depth + 1); else bodies.forEach((b) => visit(b, depth + 1)); }
      else if (prog === 'eval') visit(args.join(' '), depth + 1);
      if (INTERPRETERS.test(prog)) {
        const f = args.findIndex((a) => /^(-c|-e|-E|-p|-r|--eval|--print)$/.test(a));
        const code = [f >= 0 ? args[f + 1] ?? '' : '', ...bodies].join('\n');
        if (WRITE_CODE.test(code)) {
          const destructive = /unlink|rmSync|rmdir|\brm\s*[(]|rename|os\.remove|shutil/.test(code);
          for (const t of code.match(/[\w.~$/{}*-]+/g) ?? []) if (t.includes('/') || /^\.(boundary|progress\.json|mcp\.json)$|^(flow-active|approvals\.jsonl|settings(\.local)?\.json)$/.test(t)) add(t, destructive);
        }
      }
    };
    for (const s of segs) onSeg(s.words, s.redirs, s.bodies);
    for (const s of subs) visit(s, depth + 1);
    for (const a of ariths) for (const s of lex(a).subs) visit(s, depth + 1);
  };
  visit(cmd, 0);
  return out;
}

/** CI paths a call would change (they ask rather than deny). */
function asks(call, env) {
  if (!call || typeof call !== 'object') return null;
  const project = resolve(env.CLAUDE_PROJECT_DIR || call.cwd || process.cwd());
  const b = bases(project);
  const input = call.tool_input ?? {};
  if (call.tool_name === 'Bash') {
    if (typeof input.command !== 'string' || input.command.length > MAX_COMMAND) return null;
    for (const w of shellWrites(input.command, resolve(call.cwd || project), env)) { const why = askWhy(w.path, b); if (why) return `the command changes ${why}`; }
    return null;
  }
  const path = input.file_path ?? input.notebook_path;
  const why = typeof path === 'string' ? askWhy(resolve(call.cwd || project, path), b) : null;
  return why ? `${call.tool_name} on ${why}` : null;
}

function decide(call, env) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return 'the hook input is not a JSON object';
  const project = resolve(env.CLAUDE_PROJECT_DIR || call.cwd || process.cwd());
  const b = bases(project);
  const input = call.tool_input ?? {};
  if (call.tool_name === 'Bash') {
    if (typeof input.command !== 'string') return 'the command is not text';
    if (input.command.length > MAX_COMMAND) return `the command is over ${MAX_COMMAND} characters, too long to check`;
    for (const w of shellWrites(input.command, resolve(call.cwd || project), env)) {
      const why = protectedWhy(w.path, b, w.destructive);
      if (why) return `the command changes ${why}`;
    }
    return null;
  }
  const path = input.file_path ?? input.notebook_path;
  if (typeof path !== 'string') return null;
  const why = protectedWhy(resolve(call.cwd || project, path), b);
  return why ? `${call.tool_name} on ${why}` : null;
}

function main(raw) {
  if (process.env.HARNESS_MAINTAINER === '1') return;
  let call;
  try { call = JSON.parse(raw); } catch { call = null; }
  const why = decide(call, process.env);
  if (!why) {
    const ci = asks(call, process.env);
    if (ci) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask',
      permissionDecisionReason: `Protect guard: ${ci}. CI definitions run with the repository's secrets; the human approves each change.` } }));
    return;
  }
  const malformed = /not a JSON object|not text|too long to check/.test(why);
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: malformed ? 'ask' : 'deny',
      permissionDecisionReason: `Protect guard: ${why}. ${malformed ? 'The human decides.' : 'Guards, evals, approvals and flow state are changed by their own tools or by a human maintainer (HARNESS_MAINTAINER=1 in the environment Claude Code starts with), never by an agent.'}`,
    },
  }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = '';
  process.stdin.on('data', (d) => (input += d)).on('end', () => main(input));
}
