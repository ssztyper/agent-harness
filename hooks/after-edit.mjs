#!/usr/bin/env node
// PostToolUse hook: after a file edit, format the file and run its lint, and hand the findings back to the agent as
// context, so a syntax error is seen at the edit that made it, not three steps later in a test run.
// Rules come from hooks/after-edit.json: a glob, then "format" and/or "lint" as argv lists where {file} is the edited
// path. They run without a shell (a file name cannot become a command), with a time limit, from the project root.
// It never blocks and never fails the agent: any error prints nothing and exits 0. Only files inside the project are
// checked; a symlink is not followed out. Lint output is capped and key shapes are hidden before the agent sees them.
// Input: Claude Code's PostToolUse JSON (tool_name, tool_input.file_path); other agent CLIs reach it through adapt.mjs.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { hide } from '../workers/phone/gather.mjs';

const root = resolve(process.env.CLAUDE_PROJECT_DIR || new URL('..', import.meta.url).pathname);
const EDITS = /^(Write|Edit|MultiEdit|NotebookEdit)$/;

/** A glob with ** and {a,b} as a regex over a path relative to the project. */
function globRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += '(?:.*/)?'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '{') { const end = glob.indexOf('}', i); re += `(?:${glob.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|')})`; i = end; }
    else re += c.replace(/[.+^$()|[\]\\?]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

try {
  const call = JSON.parse(readFileSync(0, 'utf8'));
  const fp = call.tool_input?.file_path ?? call.tool_input?.notebook_path;
  if (!EDITS.test(call.tool_name ?? '') || typeof fp !== 'string') process.exit(0);
  const abs = isAbsolute(fp) ? fp : join(root, fp);
  if (!existsSync(abs) || lstatSync(abs).isSymbolicLink()) process.exit(0);
  const rel = relative(realpathSync(root), realpathSync(abs));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) process.exit(0);
  const cfg = JSON.parse(readFileSync(new URL('./after-edit.json', import.meta.url), 'utf8'));
  const timeout = Math.min(Number(cfg.timeoutSeconds) || 20, 60) * 1000;
  const max = Math.min(Number(cfg.maxChars) || 2000, 10000);
  const notes = [];
  for (const rule of cfg.rules ?? []) {
    if (typeof rule.glob !== 'string' || !globRe(rule.glob).test(rel)) continue;
    for (const step of ['format', 'lint']) {
      const argv = rule[step];
      if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === 'string')) continue;
      const args = argv.map((a) => a.replaceAll('{file}', rel));
      const r = spawnSync(args[0], args.slice(1), { cwd: realpathSync(root), encoding: 'utf8', timeout });
      if (r.error?.code === 'ENOENT') continue; // the tool is not installed here: nothing to say
      if (r.error || r.status !== 0) {
        const why = r.error ? `did not finish (${r.error.code})` : `exit ${r.status}`;
        const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
        notes.push(`${step} ${args[0]} on ${rel}: ${why}${out ? `\n${out}` : ''}`);
      }
    }
    break; // the first matching rule owns the file
  }
  if (notes.length) {
    let text = hide(notes.join('\n'));
    if (text.length > max) text = `${text.slice(0, max)}\n… (${text.length - max} more characters)`;
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `after-edit checks:\n${text}` } }));
  }
} catch {}
process.exit(0);
