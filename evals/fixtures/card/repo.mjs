#!/usr/bin/env node
// Builds a throwaway git repo for the review-card evals and prints its path.
//   node evals/fixtures/card/repo.mjs incomplete   task T-1 whose EVIDENCE.md is missing (flow-check verify INCOMPLETE)
//   node evals/fixtures/card/repo.mjs verified     task T-1 whose flow-check verify passes; one commit over main
//   node evals/fixtures/card/repo.mjs receipt      verified, plus a passing verify receipt (`-- node -e 0`): ready
//   node evals/fixtures/card/repo.mjs dirty        receipt, but HEAD holds a broken add and the fixed one is uncommitted
//   node evals/fixtures/card/repo.mjs unicode      receipt, plus a committed hooks/é.mjs outside Edits
//   node evals/fixtures/card/repo.mjs snapshot     receipt; live TASK.md Edits "src/**, tools/**", snapshot
//                                                  log/queue/tasks/T-1.md Edits "src/**"; tools/helper.mjs changed
// The repo has main with one commit and the branch "work" checked out, with the task's change committed on it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const kind = process.argv[2];
const KINDS = ['incomplete', 'verified', 'receipt', 'dirty', 'unicode', 'snapshot'];
if (!KINDS.includes(kind)) { console.error(`usage: repo.mjs ${KINDS.join('|')}`); process.exit(2); }
const d = mkdtempSync(join(tmpdir(), 'card-'));
const put = (p, s) => { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), s); };
const git = (...a) => execFileSync('git', ['-C', d, '-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });

git('init', '-q', '-b', 'main');
put('src/add.mjs', 'export const add = (a, b) => a - b;\n');
git('add', '-A'); git('commit', '-qm', 'base');
git('checkout', '-qb', 'work');
put('src/add.mjs', 'export const add = (a, b) => a + b;\n');
put('tasks/T-1/TASK.md', `# Fix add\nGoal: add returns the sum of its two numbers.\nEdits: src/**${kind === 'snapshot' ? ', tools/**' : ''}\n`);
put('tasks/T-1/SPEC.md', '# Spec\n- AC-01: add(2, 3) returns 5.\n');
if (kind !== 'incomplete') {
  put('tasks/T-1/log/run.txt', 'add(2, 3) = 5\n');
  put('tasks/T-1/log/screen.png', 'png-bytes');
  put('tasks/T-1/EVIDENCE.md', '# Evidence\n\nBuilt by: builder-agent\n\n## AC-01\nResult: pass\nShown by: `log/run.txt`, `log/screen.png`\n\n## Review\nBy: critic-agent\nVerdict: pass\n');
}
git('add', '-A'); git('commit', '-qm', 'Fix add; notes from /home/alice/work kept out');
if (kind === 'dirty') {
  put('src/add.mjs', 'export const add = (a, b) => a - b;\n');
  git('commit', '-qam', 'Tidy add');
  put('src/add.mjs', 'export const add = (a, b) => a + b;\n');
}
if (kind === 'unicode') { put('hooks/\u00e9.mjs', 'export default 1;\n'); git('add', '-A'); git('commit', '-qm', 'Add a hook'); }
if (kind === 'snapshot') {
  put('tools/helper.mjs', 'export const help = 1;\n'); git('add', '-A'); git('commit', '-qm', 'Add a helper');
  put('log/queue/tasks/T-1.md', '# Fix add\nGoal: add returns the sum of its two numbers.\nEdits: src/**\n');
}
if (kind !== 'incomplete' && kind !== 'verified') {
  execFileSync(process.execPath, [join(import.meta.dirname, '../../../tools/verify-run.mjs'), join(d, 'tasks/T-1'), '--repo', d, '--', 'node', '-e', '0'], { stdio: 'ignore' });
}
console.log(d);
