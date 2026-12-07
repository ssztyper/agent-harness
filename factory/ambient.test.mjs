// Checks of factory/ambient.mjs in a throwaway root, with a fake `claude` and a fake alert command (no model calls):
// an event starts one run with its log line, a repeat does nothing, changed content is a conflict and no rerun, a bad
// shape is rejected and reported, hooks fire once, the daily budget holds, and the test-gap template's fetch works.
//   node factory/ambient.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const AMBIENT = join(here, 'ambient.mjs'), EVENTS = join(here, 'events.mjs');
const root = mkdtempSync(join(tmpdir(), 'ambient-'));
const bin = join(root, 'bin'); mkdirSync(bin); mkdirSync(join(root, 'log'));
const answer = join(root, 'answer.md'), calls = join(root, 'claude-calls'), alerts = join(root, 'alerts');
writeFileSync(join(bin, 'claude'), `#!/bin/sh
echo x >> ${JSON.stringify(calls)}
node -e 'console.log(JSON.stringify({result: require("fs").readFileSync(process.argv[1], "utf8"), total_cost_usd: 0.01}))' ${JSON.stringify(answer)}
`);
writeFileSync(join(bin, 'alert'), `#!/bin/sh\necho "$HOOK_NOTE" >> ${JSON.stringify(alerts)}\n`);
chmodSync(join(bin, 'claude'), 0o755); chmodSync(join(bin, 'alert'), 0o755);
const env = { ...process.env, EVENTS_ROOT: root, PATH: `${bin}:${process.env.PATH}`, MOSHI: join(bin, 'alert') };
delete env.EVENT_JSON;
const node = (...args) => { const r = spawnSync('node', args, { encoding: 'utf8', env, cwd: root }); return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
const count = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0);
const runs = () => (existsSync(join(root, 'log', 'ambient.jsonl')) ? readFileSync(join(root, 'log', 'ambient.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const watch = () => node(EVENTS, 'watch', 'src', '--once', '--job', `node ${JSON.stringify(AMBIENT)} run gap`);
const good = '## Summary\nThe change adds a parser with no test for empty input.\n\n## Next\nAdd one test for empty input.\n';

const job = join(root, 'jobs', 'gap'); mkdirSync(job, { recursive: true });
writeFileSync(join(job, 'pipeline.json'), JSON.stringify({
  fetch: 'echo "$EVENT_JSON"', skipIf: 'NOTHING-CHANGED', prompt: 'Summarise the input.', model: 'haiku', output: 'out/{id}.md',
  check: { sections: ['Summary', 'Next'], minWords: 5, maxWords: 80, links: true }, budgetUsd: 0.03 }));
writeFileSync(join(job, 'hooks.json'), JSON.stringify([
  { id: 'report', trigger: { source: 'ambient', type: 'ambient.done' }, condition: { path: 'payload.job', value: 'gap' }, response: { kind: 'alert' }, note: 'report' },
  { id: 'failed', trigger: { source: 'ambient', type: 'ambient.failed' }, condition: { path: 'payload.job', value: 'gap' }, response: { kind: 'alert' }, note: 'failed' },
  { id: 'conflict', trigger: { source: 'src', kind: 'change' }, response: { kind: 'alert' }, note: 'conflict' }]));

let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${n} ${name}`); };
const alertList = () => (existsSync(alerts) ? readFileSync(alerts, 'utf8').trim().split('\n') : []);
try {
  t('an event starts one run, logged as started by the event, output kept, report hook fires', () => {
    writeFileSync(answer, good);
    assert.equal(node(EVENTS, 'emit', 'src', 'item.new', 'e1', '{"n":1}').out.trim(), 'new');
    assert.equal(watch().code, 0);
    const [l] = runs();
    assert.equal(l.started_by, 'event'); assert.equal(l.result, 'done'); assert.equal(l.event, 'e1'); assert.equal(l.cost, 0.01);
    assert.ok(existsSync(join(root, 'out', 'e1.md')));
    assert.deepEqual(alertList(), ['report']);
  });
  t('a repeat (same id, same content) does nothing', () => {
    assert.equal(node(EVENTS, 'emit', 'src', 'item.new', 'e1', '{"n":1}').out.trim(), 'repeat');
    watch();
    assert.equal(runs().length, 1); assert.equal(count(calls), 1);
  });
  t('the same id with new content is a conflict for a person, never a rerun', () => {
    assert.equal(node(EVENTS, 'emit', 'src', 'item.new', 'e1', '{"n":2}').out.trim(), 'change');
    watch();
    assert.equal(runs().length, 1); assert.equal(count(calls), 1);
    assert.deepEqual(alertList(), ['report', 'conflict']);
  });
  t('a run by hand is logged as started by hand; running the same event again does nothing', () => {
    assert.equal(node(AMBIENT, 'run', 'gap', '--id', 'h1').code, 0);
    assert.equal(runs().at(-1).started_by, 'hand');
    node(AMBIENT, 'run', 'gap', '--id', 'h1');
    assert.equal(runs().length, 2); assert.equal(count(calls), 2);
  });
  t('code ends a run with nothing to do before any model call', () => {
    node(EVENTS, 'emit', 'src', 'item.new', 'e2', '{"note":"NOTHING-CHANGED"}'); watch();
    assert.equal(runs().at(-1).result, 'nothing'); assert.equal(count(calls), 2);
  });
  t('a wrong shape is rejected, never kept as the result, and reported as failed', () => {
    writeFileSync(answer, '## Summary\nSee [the spec](docs/missing.md) for more words here.\n');
    node(EVENTS, 'emit', 'src', 'item.new', 'e3', '{"n":3}'); watch();
    const l = runs().at(-1);
    assert.equal(l.result, 'failed');
    assert.ok(l.check.problems.some((p) => p.includes('## Next')) && l.check.problems.some((p) => p.includes('docs/missing.md')));
    assert.ok(existsSync(join(root, 'out', 'e3.rejected.md')) && !existsSync(join(root, 'out', 'e3.md')));
    assert.equal(alertList().at(-1), 'failed');
  });
  t('hooks fire once per event, however often the watcher runs', () => {
    watch(); watch();
    const a = alertList();
    assert.deepEqual(a, ['report', 'conflict', 'report', 'failed']);
  });
  t('the daily budget holds in code: no model call once it is spent', () => {
    writeFileSync(answer, good);
    node(EVENTS, 'emit', 'src', 'item.new', 'e4', '{"n":4}'); watch();
    assert.equal(runs().at(-1).result, 'over-budget'); assert.equal(count(calls), 3);
    assert.equal(alertList().at(-1), 'failed');
  });
  t('the test-gap template: a source file with no test is listed, one with a test is not', () => {
    const repo = join(root, 'repo'); mkdirSync(join(repo, 'src'), { recursive: true }); mkdirSync(join(repo, 'test'));
    const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    git('init', '-q'); git('config', 'user.email', 't@example.test'); git('config', 'user.name', 't');
    writeFileSync(join(repo, 'src', 'parse.js'), 'export const parse = (s) => s.split(",");\n');
    writeFileSync(join(repo, 'src', 'sum.js'), 'export const sum = (a) => a.reduce((x, y) => x + y, 0);\n');
    writeFileSync(join(repo, 'test', 'sum.test.js'), 'import { sum } from "../src/sum.js";\n');
    git('add', '.'); git('commit', '-qm', 'parse and sum');
    const sha = git('rev-parse', 'HEAD').stdout.trim();
    const tpl = join(here, '..', 'templates', 'ambient', 'test-gap');
    const r = spawnSync('bash', [join(tpl, 'fetch.sh')], { cwd: repo, encoding: 'utf8', env: { ...env, EVENT_ID: sha } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Untested source files: src\/parse\.js$/m);
    writeFileSync(join(repo, 'test', 'parse.test.js'), 'import { parse } from "../src/parse.js";\n');
    writeFileSync(join(repo, 'src', 'parse.js'), 'export const parse = (s) => s.split(";");\n');
    git('add', '.'); git('commit', '-qm', 'parse with its test');
    const r2 = spawnSync('bash', [join(tpl, 'fetch.sh')], { cwd: repo, encoding: 'utf8', env: { ...env, EVENT_ID: git('rev-parse', 'HEAD').stdout.trim() } });
    assert.match(r2.stdout, /^Untested source files: none$/m);
    assert.ok(new RegExp(JSON.parse(readFileSync(join(tpl, 'pipeline.json'), 'utf8')).skipIf, 'm').test(r2.stdout));
  });
  t('install-hook copies the template job and writes a post-commit that only emits and runs in the background', () => {
    const repo = join(root, 'repo');
    cpSync(join(here, '..', 'templates'), join(root, 'templates'), { recursive: true });
    const r = node(AMBIENT, 'install-hook', '--repo', repo, '--job', 'test-gap');
    assert.equal(r.code, 0, r.out);
    assert.ok(existsSync(join(root, 'jobs', 'test-gap', 'pipeline.json')));
    const hook = readFileSync(join(repo, '.git', 'hooks', 'post-commit'), 'utf8');
    assert.match(hook, /on-commit/); assert.match(hook, /nohup .* &\n$/);
  });
  t('one watcher per job: a lock left by a dead run is taken over, a live one is waited for', () => {
    const lockTest = `process.env.EVENTS_ROOT=${JSON.stringify(root)};const {withLock}=await import(${JSON.stringify(AMBIENT)});const fs=await import('node:fs');
fs.mkdirSync(${JSON.stringify(join(root, 'log', 'ambient-x.lock'))});fs.writeFileSync(${JSON.stringify(join(root, 'log', 'ambient-x.lock', 'pid'))},'999999');
console.log(withLock('ambient-x',()=>'took-over'));
fs.mkdirSync(${JSON.stringify(join(root, 'log', 'ambient-x.lock'))});fs.writeFileSync(${JSON.stringify(join(root, 'log', 'ambient-x.lock', 'pid'))},String(process.ppid));
try{withLock('ambient-x',()=>'ran',300);console.log('ran-anyway')}catch(e){console.log('waited:',e.message.includes('too long'))}`;
    const r = spawnSync('node', ['--input-type=module', '-e', lockTest], { encoding: 'utf8', env });
    assert.match(r.stdout, /took-over/, r.stderr); assert.match(r.stdout, /waited: true/, r.stdout + r.stderr);
  });
  console.log(`ambient test: ${n}/11 pass`);
} finally { rmSync(root, { recursive: true, force: true }); }
