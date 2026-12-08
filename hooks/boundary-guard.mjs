#!/usr/bin/env node
// PreToolUse hook (Edit, Write, MultiEdit, NotebookEdit, Bash): while a task-flow step is active, a file edit outside that
// step's "Edits:" globs is refused, because a worker that tidies a neighbour's file breaks work it was never given
// and a later step cannot tell who changed what. The boundary comes from WORKER_BOUNDARY (comma-separated globs, set
// in a worker's environment) or from the active task: <root>/log/flow-active names the task folder, whose .boundary
// file `tools/flow-check.mjs <task> implement --step N` wrote. The task's own folder (evidence, notes) stays writable.
// Always, active step or not: .boundary, .progress.json and log/flow-active are never written by a file tool (only
// flow-check writes them), because a worker that rewrites its own boundary has none.
// While a step is active: a path through a symlink inside the project is refused (a dangling link too), because a
// link inside the boundary can point anywhere; and Bash writes (same detector as protect-guard.mjs: >, tee, sed -i,
// cp, mv, rm, ...) inside the project are held to the same globs, best effort. Bash writes outside the project pass.
// No active boundary: the hook says nothing else and the edit goes on. Root: CLAUDE_PROJECT_DIR, else the call's cwd.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_COMMAND } from './outward-guard.mjs';
import { real as realFollow, shellWrites } from './protect-guard.mjs';

/** Real path of a file that may not exist yet: the nearest existing parent is resolved, the rest appended. */
function real(p) {
  try { return realpathSync(p); } catch { const up = dirname(p); return up === p ? p : join(real(up), basename(p)); }
}

/** A path glob as a RegExp: ** crosses folders, * and ? stay inside one. */
export function globRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function boundary(root) {
  if (process.env.WORKER_BOUNDARY) return { step: 'this worker', edits: process.env.WORKER_BOUNDARY.split(',').map((s) => s.trim()).filter(Boolean), task: null };
  const pointer = join(root, 'log', 'flow-active');
  if (!existsSync(pointer)) return null;
  const task = real(readFileSync(pointer, 'utf8').trim());
  const file = join(task, '.boundary');
  if (!existsSync(file)) return null;
  try { const b = JSON.parse(readFileSync(file, 'utf8')); return { step: `step ${b.step} (${b.title})`, edits: b.edits ?? [], task }; } catch { return null; }
}

const FLOW_STATE = (rel, abs) => basename(abs) === '.boundary' || basename(abs) === '.progress.json' || rel === 'log/flow-active';

/** The first symlink on the way from `base` down to `abs` (both lexical), or null. */
function linkOnPath(base, abs) {
  const rel = relative(base, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  let p = base;
  for (const part of rel.split(sep)) {
    p = join(p, part);
    try { if (lstatSync(p).isSymbolicLink()) return p; } catch { return null; }
  }
  return null;
}

const deny = (reason) => {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Boundary guard: ${reason}` } }));
  process.exit(0);
};

function judge(call) {
  const given = resolve(process.env.CLAUDE_PROJECT_DIR ?? call.cwd ?? process.cwd());
  const root = real(given);
  const cwd = resolve(call.cwd ?? given);
  const bash = call.tool_name === 'Bash';
  const path = call.tool_input?.file_path ?? call.tool_input?.notebook_path;
  if (!bash && typeof path !== 'string') return;
  const cmd = String(call.tool_input?.command ?? '');
  // An over-long command is not lexed here; protect-guard.mjs and outward-guard.mjs ask about it.
  const targets = bash ? (cmd.length > MAX_COMMAND ? [] : shellWrites(cmd, cwd).map((w) => w.path)) : [isAbsolute(path) ? path : resolve(root, path)];
  if (!bash) {
    const abs = realFollow(targets[0]);
    if (FLOW_STATE(relative(root, abs).split(sep).join('/'), abs)) deny(`${basename(abs)} is flow state: only tools/flow-check.mjs writes it.`);
  }
  const b = boundary(root);
  if (!b) return;
  for (const lexical of targets) {
    const link = linkOnPath(given, lexical) ?? linkOnPath(root, lexical);
    if (link && !bash) deny(`${relative(root, link) || link} is a symlink; while a step is active, edit the real path, not a link.`);
    const abs = realFollow(lexical);
    const rel = relative(root, abs).split(sep).join('/');
    if (bash && (rel.startsWith('..') || isAbsolute(rel))) continue;
    if (bash && FLOW_STATE(rel, abs)) deny(`${rel} is flow state: only tools/flow-check.mjs writes it.`);
    if (b.task && (abs === b.task || abs.startsWith(b.task + sep))) continue;
    if (!rel.startsWith('..') && b.edits.some((g) => globRe(g).test(rel))) continue;
    deny(`${rel} is outside ${b.step}, which may edit only ${b.edits.join(', ')}. ` +
      'Finish this step, or add the file to the step\'s Edits in PLAN.md and run flow-check plan and implement again.');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = '';
  process.stdin.on('data', (d) => (input += d)).on('end', () => {
    let call;
    try { call = JSON.parse(input); } catch { call = null; }
    if (!call || typeof call !== 'object' || Array.isArray(call)) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'Boundary guard: the hook input is not a JSON object. The human decides.' } }));
      return;
    }
    judge(call);
  });
}
