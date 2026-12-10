#!/usr/bin/env node
// Stop hook: when this session edited files outside runs/ and no run record changed with them, block once per session
// and ask for the record (tools/runs.mjs new, or update today's). Off unless the project has a runs/ folder.
// "This session edited" = a Write/Edit/MultiEdit/NotebookEdit call in its transcript on a file that git still shows
// as changed, so edits left over from earlier work, and read-only or headless sessions, are never asked. A file
// changed only by a shell command is not seen.
// Input: JSON on stdin (session_id, transcript_path). Pass: print nothing, exit 0. Block: print
// {"decision":"block","reason":"…"}, exit 0.
// It never fails the agent: any error lets it stop. The once-per-session flag lives in log/runs-stop/, which
// protect-guard.mjs keeps agents from writing, because a flag any shell can write is an off-switch.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

const root = resolve(process.env.CLAUDE_PROJECT_DIR || new URL('..', import.meta.url).pathname);
try {
  if (!existsSync(join(root, 'runs'))) process.exit(0);
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const flag = join(root, 'log', 'runs-stop', String(input.session_id ?? 'none').replace(/[^\w-]/g, '_'));
  if (existsSync(flag)) process.exit(0);
  const out = execFileSync('git', ['-C', root, 'status', '--porcelain', '-uall'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const files = out.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop());
  // Files this session's own file tools touched, from its transcript (no transcript: nothing to hold it to).
  const edited = new Set();
  for (const line of readFileSync(String(input.transcript_path), 'utf8').split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    for (const it of Array.isArray(d?.message?.content) ? d.message.content : []) {
      const fp = it?.type === 'tool_use' && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(it.name) ? it.input?.file_path ?? it.input?.notebook_path : null;
      if (typeof fp !== 'string') continue;
      const abs = isAbsolute(fp) ? fp : join(root, fp);
      // The project may sit behind a symlink (/var → /private/var): take the form that stays inside it.
      for (const r of [root, realpathSync(root)]) { const rel = relative(r, abs); if (!rel.startsWith('..')) { edited.add(rel); break; } }
    }
  }
  const work = files.filter((f) => edited.has(f) && !f.startsWith('runs/') && !f.startsWith('log/'));
  const record = files.some((f) => /^runs\/\d{4}-\d{2}-\d{2}-.+\.md$/.test(f));
  if (!work.length || record) process.exit(0);
  mkdirSync(join(root, 'log', 'runs-stop'), { recursive: true });
  writeFileSync(flag, new Date().toISOString());
  const shown = work.slice(0, 3).join(', ') + (work.length > 3 ? ' …' : '');
  console.log(JSON.stringify({ decision: 'block', reason: `Files changed (${shown}) and no run record changed with them. Start one with \`node tools/runs.mjs new <slug> < first-prompt.txt\` or update today's record in runs/: Progress, Log, Verification, and a "Used" line for each KEEP.md finding that changed what you did. This asks once per session.` }));
} catch {}
process.exit(0);
