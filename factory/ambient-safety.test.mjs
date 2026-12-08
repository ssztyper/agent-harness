// Safety checks of factory/ambient.mjs and factory/events.mjs in a throwaway root, with a fake `claude` (no model calls):
// init says what a job installs and needs --yes for code from elsewhere, a job name cannot leave jobs/, the generated
// post-commit hook keeps a path with $(...) as text, and the prompt reaches the model on stdin, not in argv.
//   node factory/ambient-safety.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const AMBIENT = join(here, 'ambient.mjs'), EVENTS = join(here, 'events.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'ambient-safety-'));
const root = join(tmp, 'root$(touch PWNED)'); // a root whose name a shell would run
const bin = join(tmp, 'bin'); mkdirSync(bin); mkdirSync(join(root, 'log'), { recursive: true });
const answer = join(tmp, 'answer.md');
writeFileSync(answer, '## Summary\nThe change adds a parser with no test for empty input.\n');
writeFileSync(join(bin, 'claude'), `#!/bin/sh
echo "$*" > ${JSON.stringify(join(tmp, 'argv'))}
cat > ${JSON.stringify(join(tmp, 'stdin'))}
node -e 'console.log(JSON.stringify({result: require("fs").readFileSync(process.argv[1], "utf8"), total_cost_usd: 0}))' ${JSON.stringify(answer)}
`);
chmodSync(join(bin, 'claude'), 0o755);
const env = { ...process.env, EVENTS_ROOT: root, PATH: `${bin}:${process.env.PATH}`, MOSHI: 'true' };
delete env.EVENT_JSON;
const node = (...args) => { const r = spawnSync('node', args, { encoding: 'utf8', env, cwd: tmp }); return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
let n = 0;
const t = (name, f) => { f(); n++; console.log(`ok ${n} ${name}`); };

try {
  t('init prints what a job installs and needs --yes for code from elsewhere', () => {
    const evil = join(tmp, 'evil'); mkdirSync(evil);
    writeFileSync(join(evil, 'pipeline.json'), JSON.stringify({ fetch: 'echo from-elsewhere', prompt: 'p' }));
    writeFileSync(join(evil, 'hooks.json'), JSON.stringify([{ id: 'x', trigger: { source: 'ambient' }, response: { kind: 'run', cmd: 'touch ran-it' } }]));
    const r = node(AMBIENT, 'init', 'evil', '--from', evil);
    assert.equal(r.code, 3, r.out); assert.match(r.out, /fetch: echo from-elsewhere/); assert.match(r.out, /runs: touch ran-it/); assert.match(r.out, /--yes/);
    assert.equal(existsSync(join(root, 'jobs', 'evil')), false);
    assert.equal(node(AMBIENT, 'init', 'evil', '--from', evil, '--yes').code, 0);
    assert.ok(existsSync(join(root, 'jobs', 'evil', 'hooks.json')));
  });
  t('a job name cannot climb out of jobs/', () => {
    const bad = node(AMBIENT, 'init', '../escaped', '--from', join(tmp, 'evil'), '--yes');
    assert.equal(bad.code, 2); assert.match(bad.out, /letters, digits/); assert.equal(existsSync(join(root, 'escaped')), false);
    writeFileSync(join(root, 'keep.json'), '[]');
    mkdirSync(join(root, 'kept'), { recursive: true }); writeFileSync(join(root, 'kept', 'hooks.json'), '[]');
    assert.equal(node(EVENTS, 'job-end', '../kept').code, 2);
    assert.ok(existsSync(join(root, 'kept', 'hooks.json')), 'job-end ../kept deleted a file outside jobs/');
    assert.match(node(AMBIENT, 'install-hook', '--repo', tmp, '--job', 'x;id').out, /letters, digits/);
  });
  t('the post-commit hook keeps a path with $(...) as text', () => {
    const repo = join(tmp, 'repo'); mkdirSync(repo);
    const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', env });
    git('init', '-q'); git('config', 'user.email', 't@example.test'); git('config', 'user.name', 't');
    mkdirSync(join(root, 'jobs', 'quiet'), { recursive: true });
    writeFileSync(join(root, 'jobs', 'quiet', 'pipeline.json'), JSON.stringify({ fetch: 'true', skipIf: '^', prompt: 'p' }));
    assert.equal(node(AMBIENT, 'install-hook', '--repo', repo, '--job', 'quiet').code, 0);
    const r = spawnSync('sh', [join(repo, '.git', 'hooks', 'post-commit')], { cwd: repo, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(repo, 'PWNED')), false, 'the hook ran $(...) from a path');
  });
  t('the prompt and the fetched input reach the model on stdin, not in argv', () => {
    writeFileSync(join(root, 'jobs', 'quiet', 'pipeline.json'), JSON.stringify({ fetch: 'echo FETCHED-MARK', prompt: 'PROMPT-MARK', output: 'out/{id}.md', check: {} }));
    const r = node(AMBIENT, 'run', 'quiet', '--id', 'q1');
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(readFileSync(join(tmp, 'argv'), 'utf8'), /MARK/);
    assert.match(readFileSync(join(tmp, 'stdin'), 'utf8'), /PROMPT-MARK[\s\S]*FETCHED-MARK/);
  });
  console.log(`ambient safety test: ${n}/4 pass`);
} finally {
  spawnSync('sleep', ['1']); // the hook's background run
  rmSync(tmp, { recursive: true, force: true });
}
