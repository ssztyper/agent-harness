// Supply-chain shape of the GitHub workflows: every action pinned to a full commit SHA, every job with a time limit,
// and the CI worker reading only its workspace, keeping its MCP config out of it, running an exact Claude Code version,
// swallowing no failure, and uploading only after a secret scan passed. One line per finding, then a summary.
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const files = [
  ...(existsSync('.github/workflows') ? readdirSync('.github/workflows').filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`) : []),
  'workers/ci-worker/worker.yml',
].filter(existsSync);
let bad = 0;
const fail = (msg) => { console.log(`FAIL ${msg}`); bad++; };
for (const f of files) {
  const t = readFileSync(f, 'utf8');
  for (const m of t.matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)) {
    if (!/@[0-9a-f]{40}$/.test(m[1])) fail(`${f}: ${m[1]} is not pinned to a commit SHA`);
    else if (!/#\s*v\d/.test(m[2])) fail(`${f}: ${m[1]} names no tag in a comment`);
  }
  const jobs = t.split(/^jobs:\s*$/m)[1] ?? '';
  for (const j of jobs.split(/^ {2}(?=[\w-]+:\s*$)/m).slice(1)) {
    if (!/^\s+timeout-minutes:\s*\d+/m.test(j)) fail(`${f}: job ${j.split(':')[0]} has no timeout-minutes`);
  }
  if (!/^permissions:\s*\n\s+contents:\s*read\s*$/m.test(t)) fail(`${f}: top-level permissions are not contents: read`);
}
const w = existsSync('workers/ci-worker/worker.yml') ? readFileSync('workers/ci-worker/worker.yml', 'utf8') : '';
if (!/"Read\(\.\/\*\*\)"/.test(w) || /"Read"/.test(w)) fail('worker.yml: Read is not limited to the workspace (Read(./**))');
if (!/RUNNER_TEMP[^\n]*mcp\.json/.test(w) || /writeFileSync\("mcp\.json"/.test(w)) fail('worker.yml: mcp.json is written into the workspace, not $RUNNER_TEMP');
if (!/@anthropic-ai\/claude-code@\d+\.\d+\.\d+\b/.test(w)) fail('worker.yml: Claude Code is not pinned to an exact version');
if (/\|\|\s*(true|echo)/.test(w)) fail('worker.yml: a step swallows a failure (|| true / || echo)');
const scan = w.indexOf('id: scan'), upload = w.indexOf('upload-artifact');
if (scan < 0 || upload < scan || !/steps\.scan\.outcome == 'success'/.test(w.slice(upload))) fail('worker.yml: the upload does not wait for a passed secret scan');
console.log(bad ? `workflows: ${bad} problems in ${files.length} files` : `workflows: ok (${files.length} files)`);
process.exit(bad ? 1 : 0);
