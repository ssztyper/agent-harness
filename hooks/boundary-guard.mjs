#!/usr/bin/env node
// PreToolUse hook (Edit, Write, MultiEdit, NotebookEdit): while a task-flow step is active, a file edit outside that
// step's "Edits:" globs is refused, because a worker that tidies a neighbour's file breaks work it was never given
// and a later step cannot tell who changed what. The boundary comes from WORKER_BOUNDARY (comma-separated globs, set
// in a worker's environment) or from the active task: <root>/log/flow-active names the task folder, whose .boundary
// file `tools/flow-check.mjs <task> implement --step N` wrote. The task's own folder (evidence, notes) stays writable.
// No active boundary: the hook says nothing and the edit goes on. Root: CLAUDE_PROJECT_DIR, else the call's cwd.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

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

let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  let call;
  try { call = JSON.parse(input); } catch { process.exit(0); }
  const path = call.tool_input?.file_path ?? call.tool_input?.notebook_path;
  if (!path) process.exit(0);
  const root = real(resolve(process.env.CLAUDE_PROJECT_DIR ?? call.cwd ?? process.cwd()));
  const b = boundary(root);
  if (!b) process.exit(0);
  const abs = real(isAbsolute(path) ? path : resolve(root, path));
  if (b.task && (abs === b.task || abs.startsWith(b.task + sep))) process.exit(0);
  const rel = relative(root, abs).split(sep).join('/');
  if (!rel.startsWith('..') && b.edits.some((g) => globRe(g).test(rel))) process.exit(0);
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Boundary guard: ${rel} is outside ${b.step}, which may edit only ${b.edits.join(', ')}. ` +
        'Finish this step, or add the file to the step\'s Edits in PLAN.md and run flow-check plan and implement again.',
    },
  }));
});
