// Checks of `eval.mjs --since` / `--list` in a throwaway git repo: a change runs the cases whose scope it touches
// (imports followed), skips the rest, and the safety rules run everything when nothing says what a file affects.
//   node tools/eval-scope.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = new URL('.', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'scope-'));
const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' });
mkdirSync(join(root, 'tools'));
mkdirSync(join(root, 'evals'));
for (const f of ['eval.mjs', 'eval-scope.mjs']) copyFileSync(join(here, f), join(root, 'tools', f));
writeFileSync(join(root, 'tools/a.mjs'), "import './b.mjs';\nconsole.log('a');\n");
writeFileSync(join(root, 'tools/b.mjs'), "export const b = 1;\n");
writeFileSync(join(root, 'tools/c.mjs'), "console.log('c');\n");
writeFileSync(join(root, 'tools/d.mjs'), "console.log('d');\n");
// A test that only spawns its tool, through new URL(): no import ties them.
writeFileSync(join(root, 'tools/d.test.mjs'), "import { spawnSync } from 'node:child_process';\nconst D = new URL('d.mjs', import.meta.url).pathname;\nconsole.log(spawnSync('node', [D], { encoding: 'utf8' }).stdout);\n");
writeFileSync(join(root, 'evals/cases.jsonl'), [
  { id: 'on-a', cmd: 'node tools/a.mjs', expect: { contains: ['a'] } },
  { id: 'on-c', cmd: 'node ./tools/c.mjs', expect: { contains: ['c'] } },
  { id: 'no-scope', cmd: 'echo free', expect: { contains: ['free'] } },
  { id: 'whole-repo', cmd: 'echo all', touches: ['**'], expect: { contains: ['all'] } },
  { id: 'on-d-test', cmd: 'node tools/d.test.mjs', expect: { contains: ['d'] } },
  { id: 'folder-check', cmd: 'for f in tools/*.mjs; do node --check $f; done; echo checked', expect: { contains: ['checked'] } },
].map((c) => JSON.stringify(c)).join('\n') + '\n');
git('init', '-q');
git('add', '-A');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');

const list = (ref = 'HEAD') => {
  const r = spawnSync('node', ['tools/eval.mjs', 'evals/cases.jsonl', '--list', '--since', ref], { cwd: root, encoding: 'utf8' });
  return { code: r.status, runs: r.stdout.split('\n').filter((l) => l.startsWith('RUN ')).map((l) => l.split(' ')[2]).sort(), out: r.stdout + r.stderr };
};
const reset = () => { git('checkout', '-q', '.'); git('clean', '-qfd'); };
let n = 0;
const t = (name, f) => { f(); reset(); n++; console.log(`ok ${n} ${name}`); };

t('nothing changed: only the unscoped case runs', () => {
  assert.deepEqual(list().runs, ['no-scope']);
});
t('a change to an imported module runs the case that loads it, not the others', () => {
  appendFileSync(join(root, 'tools/b.mjs'), '// x\n');
  assert.deepEqual(list().runs, ['folder-check', 'no-scope', 'on-a', 'whole-repo']);
});
t('a path written as ./tools/c.mjs is still that case\'s scope', () => {
  appendFileSync(join(root, 'tools/c.mjs'), '// x\n');
  assert.deepEqual(list().runs, ['folder-check', 'no-scope', 'on-c', 'whole-repo']);
});
t('a new file no narrow case covers runs every case, though a "**" case matches it', () => {
  writeFileSync(join(root, 'NOTES.md'), 'x\n');
  const r = list();
  assert.equal(r.runs.length, 6);
  assert.match(r.out, /no case covers: NOTES\.md/);
});
t('a change to the cases file runs every case', () => {
  appendFileSync(join(root, 'evals/cases.jsonl'), '\n');
  assert.equal(list().runs.length, 6);
});
t('the cases file given as an absolute path: a change to it still runs every case', () => {
  appendFileSync(join(root, 'evals/cases.jsonl'), '\n');
  const r = spawnSync('node', ['tools/eval.mjs', join(root, 'evals/cases.jsonl'), '--list', '--since', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.match(r.stdout, /6\/6 would run/);
  assert.match(r.stdout, /runner or cases changed: evals\/cases\.jsonl/);
});
t('a change to a script a test only spawns runs that test', () => {
  appendFileSync(join(root, 'tools/d.mjs'), '// x\n');
  assert.deepEqual(list().runs, ['folder-check', 'no-scope', 'on-d-test', 'whole-repo']);
});
t('a folder or wildcard a case names vouches for no file: a new file there runs every case', () => {
  writeFileSync(join(root, 'tools/new.mjs'), 'x\n');
  const r = list();
  assert.equal(r.runs.length, 6);
  assert.match(r.out, /no case covers: tools\/new\.mjs/);
});
t('a ref git cannot read is an error (exit 2), never "nothing changed"', () => {
  assert.equal(list('no-such-ref').code, 2);
});
t('a real --since run prints the skipped cases and counts them apart', () => {
  appendFileSync(join(root, 'tools/c.mjs'), '// x\n');
  const r = spawnSync('node', ['tools/eval.mjs', 'evals/cases.jsonl', '--since', 'HEAD', '--out', join(root, 'r.json')], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /SKIP on-a · not touched since HEAD/);
  assert.match(r.stdout, /4\/4 passed · 2 skipped \(since HEAD\)/);
});
rmSync(root, { recursive: true, force: true });
console.log(`${n}/10 pass`);
