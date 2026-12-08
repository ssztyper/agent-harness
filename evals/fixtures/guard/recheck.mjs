// recheck-stop.mjs probe: a recheck url on a host not in recheck-hosts.json is never fetched; a listed one is, and a
// changed source blocks the stop; a counter file in $TMPDIR is no off-switch. A local server counts the fetches.
//   node evals/fixtures/guard/recheck.mjs [path/to/recheck-stop.mjs]
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hook = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../../../hooks/recheck-stop.mjs', import.meta.url));
let hits = 0;
const server = createServer((req, res) => { hits++; res.end(`body ${hits}`); });
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${server.address().port}/src`;

function project(hosts) {
  const d = mkdtempSync(join(tmpdir(), 'recheck-'));
  mkdirSync(join(d, 'hooks'));
  mkdirSync(join(d, 'tasks', 'T1'), { recursive: true });
  copyFileSync(hook, join(d, 'hooks', 'recheck-stop.mjs'));
  writeFileSync(join(d, 'hooks', 'recheck-hosts.json'), JSON.stringify({ hosts }));
  writeFileSync(join(d, 'tasks', 'T1', 'CONTRACT.md'), `Status: open\nrecheck: ${url}\n`);
  return d;
}
const stop = (d, session) => new Promise((ok) => {
  const c = execFile('node', [join(d, 'hooks', 'recheck-stop.mjs')], { env: { ...process.env, CLAUDE_PROJECT_DIR: d } }, (e, out) => ok(out.includes('"block"') ? 'block' : 'pass'));
  c.stdin.end(JSON.stringify({ session_id: session }));
});

const out = [];
try {
  const a = project([]);
  await stop(a, randomUUID()); await stop(a, randomUUID());
  out.push(`unlisted fetches=${hits}`);
  const b = project(['127.0.0.1']);
  const s = randomUUID();
  await stop(b, s);
  out.push(`listed changed=${await stop(b, s)}`);
  writeFileSync(join(tmpdir(), `recheck-stop-${createHash('sha256').update(s).digest('hex').slice(0, 16)}`), '9');
  out.push(`tmp counter ignored=${await stop(b, s)}`);
  for (const d of [a, b]) rmSync(d, { recursive: true, force: true });
} finally { server.close(); }
console.log(out.join('\n'));
