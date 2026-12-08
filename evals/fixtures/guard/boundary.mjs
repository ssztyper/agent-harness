// The boundary guard's promises, by group, in a throwaway project: flow state is never written by file tools, a
// symlink (dangling too) is refused while a step is active, and Bash writes keep to the step's globs.
// Prints each wrong row and "<group>: <n> rows, <k> wrong"; exit 1 when any is wrong.
//   node evals/fixtures/guard/boundary.mjs [path/to/boundary-guard.mjs] <group>
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [guardArg, group] = process.argv.slice(2);
const guard = guardArg ? resolve(guardArg) : fileURLToPath(new URL('../../../hooks/boundary-guard.mjs', import.meta.url));
const P = realpathSync(mkdtempSync(join(tmpdir(), 'boundary-')));
for (const d of ['src', 'lib', 'tasks/t1', 'log']) mkdirSync(join(P, d), { recursive: true });
symlinkSync(join(P, 'lib'), join(P, 'src/to-lib'));
symlinkSync(join(P, 'lib/new.js'), join(P, 'src/dangling.js'));
const file = (tool, path) => ({ tool_name: tool, tool_input: tool === 'NotebookEdit' ? { notebook_path: path } : { file_path: join(P, path) } });
const sh = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const STEP = { WORKER_BOUNDARY: 'src/**' };
const groups = {
  state: [
    ['deny', file('Write', 'tasks/t1/.boundary')], ['deny', file('Edit', 'tasks/t1/.progress.json')], ['deny', file('Write', 'log/flow-active')],
    ['deny', file('Write', 'tasks/t1/.boundary'), STEP], ['deny', sh('echo {} > tasks/t1/.boundary'), { WORKER_BOUNDARY: 'tasks/**' }],
    ['none', file('Write', 'tasks/t1/NOTES.md')], ['none', file('Write', 'lib/a.js')],
  ],
  links: [
    ['deny', file('Write', 'src/to-lib/a.js'), { WORKER_BOUNDARY: 'src/**,lib/**' }], ['deny', file('Write', 'src/dangling.js'), STEP],
    ['deny', file('Write', 'src/dangling.js'), { WORKER_BOUNDARY: 'src/**,lib/**' }],
    ['none', file('Write', 'src/a.js'), STEP], ['none', file('Write', 'src/dangling.js')],
  ],
  shell: [
    ['deny', sh('echo x > lib/a.js'), STEP], ['deny', sh('sed -i s/a/b/ lib/a.js'), STEP], ['deny', sh('cp src/a.js lib/'), STEP],
    ['deny', sh('rm lib/a.js'), STEP], ['deny', sh('cd lib && echo x > a.js'), STEP], ['deny', sh('echo x > src/dangling.js'), STEP],
    ['none', sh('echo x > src/a.js'), STEP], ['none', sh('echo x > /tmp/boundary-x'), STEP], ['none', sh('cat lib/a.js'), STEP],
    ['none', sh('echo x > lib/a.js')], ['ask', 'not json'],
  ],
};

const rows = group ? groups[group] : Object.values(groups).flat();
let wrong = 0;
try {
  if (!rows) throw new Error(`no group ${group}; groups: ${Object.keys(groups).join(', ')}`);
  for (const [want, call, env = {}] of rows) {
    const input = typeof call === 'string' ? call : JSON.stringify({ cwd: P, ...call });
    const r = spawnSync('node', [guard], { input, cwd: P, encoding: 'utf8', env: { ...process.env, WORKER_BOUNDARY: '', CLAUDE_PROJECT_DIR: P, ...env } });
    let got = 'none';
    try { got = JSON.parse(r.stdout).hookSpecificOutput.permissionDecision; } catch {}
    if (got !== want) { wrong++; console.log(`wrong: ${JSON.stringify(call).slice(0, 140)} ${JSON.stringify(env)} → ${got}, expected ${want}${r.stderr ? ` (${r.stderr.trim().split('\n')[0]})` : ''}`); }
  }
  console.log(`${group ?? 'all'}: ${rows.length} rows, ${wrong} wrong`);
} catch (e) { console.log(e.message); wrong = 1; }
rmSync(P, { recursive: true, force: true });
process.exitCode = wrong ? 1 : 0;
