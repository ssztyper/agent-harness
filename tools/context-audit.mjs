#!/usr/bin/env node
// What Main loads before your first word, by source, so the largest raw piece can be replaced by one narrow command.
// Claude Code puts memory files (CLAUDE.md and its @imports), every skill's and agent's name + description, and the
// full definition of every tool of every connected MCP server into each conversation's start. A server with thirty
// tools costs those tokens in every session, also in the ones that never call it. This lists each source with its
// bytes (≈ tokens: bytes / 4), largest first, and names the largest raw tool set. It is the upper bound: a client that
// defers MCP tools until a search asks for them loads less at start, but every tool still costs a search and a turn.
// By default no server is started: a stdio server is a command, and a project's .mcp.json comes with the clone, so
// starting it would run whatever the repo's author wrote. --connect starts the stdio servers of your own config
// (~/.claude.json, enabled plugins, --mcp-config files) and asks each for tools/list, because only the server knows its
// tools. A project .mcp.json server starts only when you approved it yourself (enabledMcpjsonServers in
// ~/.claude/settings.json or in this project's entry of ~/.claude.json; the project's own .claude/settings*.json do
// not count, they come with the clone too) and --connect-project is given. Remote (http/sse) servers are not measured.
//   node tools/context-audit.mjs [--project <dir>] [--home <dir>] [--mcp-config <file>]... [--connect] [--connect-project] [--json]
//   node tools/context-audit.mjs ... --without <server>[,<server>]   the same audit as if those servers were removed
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const bytes = (s) => Buffer.byteLength(s, 'utf8');

/** A memory file with its @imports (relative to the file, or ~/), each file counted once. */
function memory(file, home, seen = new Set()) {
  if (!existsSync(file) || seen.has(file)) return [];
  seen.add(file);
  const text = readFileSync(file, 'utf8');
  const out = [{ kind: 'memory', name: file, bytes: bytes(text) }];
  for (const m of text.matchAll(/(?:^|\s)@((?:~\/|\.{0,2}\/)?[\w./-]+\.md)\b/gm)) {
    const p = m[1].startsWith('~/') ? join(home, m[1].slice(2)) : isAbsolute(m[1]) ? m[1] : resolve(dirname(file), m[1]);
    out.push(...memory(p, home, seen));
  }
  return out;
}

/** name + description from a SKILL.md or agent .md front matter: the part that loads at start. */
function frontMatter(file) {
  const t = readFileSync(file, 'utf8');
  const m = t.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return '';
  return m[1].split('\n').filter((l) => /^(name|description):/.test(l) || /^\s{2,}\S/.test(l)).join('\n');
}

function listing(kind, dir, owner) {
  if (!existsSync(dir)) return [];
  const files = kind === 'skill'
    ? readdirSync(dir).map((d) => join(dir, d, 'SKILL.md')).filter(existsSync)
    : readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => join(dir, f));
  const text = files.map(frontMatter).join('\n');
  return files.length ? [{ kind: `${kind}s`, name: `${owner} (${files.length})`, bytes: bytes(text) }] : [];
}

/** Install folders of the plugins enabled in ~/.claude/settings.json: [{ id, path }]. */
function plugins(home) {
  const enabled = readJson(join(home, '.claude', 'settings.json'))?.enabledPlugins ?? {};
  const installed = readJson(join(home, '.claude', 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  return Object.entries(enabled).filter(([id, on]) => on && installed[id]?.[0]?.installPath).map(([id]) => ({ id, path: installed[id][0].installPath }));
}

/** This project's entry in ~/.claude.json, looked up by the given path and by its real path. */
function projectEntry(user, project) {
  let real = project; try { real = realpathSync(project); } catch {}
  return user.projects?.[project] ?? user.projects?.[real] ?? {};
}

/** Names of project .mcp.json servers the user approved in their own files: enabledMcpjsonServers in
 * ~/.claude/settings.json or this project's ~/.claude.json entry, minus disabledMcpjsonServers there. Never the
 * project's .claude/settings*.json, which a cloned repo writes itself. */
export function approvedProjectServers(project, home) {
  const user = readJson(join(home, '.claude.json')) ?? {};
  const sources = [readJson(join(home, '.claude', 'settings.json')) ?? {}, projectEntry(user, project)];
  const list = (k) => sources.flatMap((s) => (Array.isArray(s[k]) ? s[k] : [])).filter((n) => typeof n === 'string');
  const off = new Set(list('disabledMcpjsonServers'));
  return new Set(list('enabledMcpjsonServers').filter((n) => !off.has(n)));
}

/** Every MCP server Main would connect: project .mcp.json, ~/.claude.json (user and this project), enabled plugins, extra files.
 * Each carries project: true when it comes from the project's .mcp.json. */
function servers(project, home, extra) {
  const out = [];
  const add = (from, map, isProject = false) => { for (const [name, cfg] of Object.entries(map ?? {})) out.push({ name, from, cfg, project: isProject }); };
  add('.mcp.json', readJson(join(project, '.mcp.json'))?.mcpServers, true);
  const user = readJson(join(home, '.claude.json')) ?? {};
  add('~/.claude.json', user.mcpServers);
  add('~/.claude.json (project)', projectEntry(user, project).mcpServers);
  for (const { id, path } of plugins(home)) {
    const sub = (m) => Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [k, JSON.parse(JSON.stringify(v).replaceAll('${CLAUDE_PLUGIN_ROOT}', path))]));
    add(`plugin ${id}`, sub(readJson(join(path, '.mcp.json'))?.mcpServers ?? readJson(join(path, '.mcp.json'))));
    add(`plugin ${id}`, sub(readJson(join(path, '.claude-plugin', 'plugin.json'))?.mcpServers));
  }
  for (const f of extra) add(f, readJson(f)?.mcpServers);
  return out.filter((s) => s.cfg && typeof s.cfg === 'object');
}

/** tools/list of one stdio server: { tools, bytes } or { error }. */
function toolsOf(cfg, timeoutMs = 20000) {
  return new Promise((done) => {
    let c;
    try { c = spawn(cfg.command, cfg.args ?? [], { env: { ...process.env, ...(cfg.env ?? {}) }, stdio: ['pipe', 'pipe', 'ignore'] }); } catch (e) { done({ error: e.message }); return; }
    let buf = '';
    const finish = (r) => { clearTimeout(timer); try { c.kill(); } catch {} done(r); };
    const timer = setTimeout(() => finish({ error: 'no tools/list answer in time' }), timeoutMs);
    c.on('error', (e) => finish({ error: e.message }));
    c.on('close', (code) => finish({ error: `exited (${code}) before answering tools/list` }));
    c.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) {
          c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        } else if (m.id === 2) {
          const tools = m.result?.tools ?? [];
          finish({ tools: tools.length, bytes: bytes(JSON.stringify(tools)) });
        }
      }
    });
    c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'context-audit', version: '1' } } })}\n`);
  });
}

export async function audit({ project, home, extra = [], connect = false, connectProject = false, without = [] }) {
  const rows = [];
  for (const f of [join(home, '.claude', 'CLAUDE.md'), join(project, 'CLAUDE.md'), join(project, '.claude', 'CLAUDE.md'), join(project, 'CLAUDE.local.md')]) rows.push(...memory(f, home));
  rows.push(...listing('skill', join(project, '.claude', 'skills'), 'project'), ...listing('skill', join(home, '.claude', 'skills'), 'user'));
  rows.push(...listing('agent', join(project, '.claude', 'agents'), 'project'), ...listing('agent', join(home, '.claude', 'agents'), 'user'));
  for (const { id, path } of plugins(home)) rows.push(...listing('skill', join(path, 'skills'), `plugin ${id}`), ...listing('agent', join(path, 'agents'), `plugin ${id}`));
  const approved = approvedProjectServers(project, home);
  for (const s of servers(project, home, extra)) {
    if (without.includes(s.name)) continue;
    const remote = s.cfg.type === 'http' || s.cfg.type === 'sse' || s.cfg.url;
    if (remote) { rows.push({ kind: 'mcp', name: `${s.name} (${s.from})`, bytes: null, note: 'remote: not measured' }); continue; }
    const skip = s.project && !approved.has(s.name) ? 'not started (project server, not approved)'
      : !connect ? 'not started (needs --connect)'
      : s.project && !connectProject ? 'not started (project server, needs --connect-project)' : null;
    if (skip) { rows.push({ kind: 'mcp', name: `${s.name} (${s.from})`, bytes: null, note: skip }); continue; }
    const r = await toolsOf(s.cfg);
    rows.push(r.error ? { kind: 'mcp', name: `${s.name} (${s.from})`, bytes: null, note: `not measured: ${r.error}` }
      : { kind: 'mcp', name: `${s.name} (${s.from})`, bytes: r.bytes, tools: r.tools, server: s.name });
  }
  rows.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
  const total = rows.reduce((t, r) => t + (r.bytes ?? 0), 0);
  const largest = rows.filter((r) => r.kind === 'mcp' && r.bytes).at(0) ?? null;
  return { project, total, tokens: Math.round(total / 4), rows, largest };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const opt = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a.splice(i, 2)[1] : d; };
  const flag = (n) => { const i = a.indexOf(n); return i >= 0 ? (a.splice(i, 1), true) : false; };
  const extra = []; let f; while ((f = opt('--mcp-config'))) extra.push(resolve(f));
  const project = resolve(opt('--project', process.cwd()));
  const home = resolve(opt('--home', homedir()));
  const without = (opt('--without', '') || '').split(',').filter(Boolean);
  const json = flag('--json');
  flag('--no-connect'); // the old opt-out; not starting is now the default
  const connectProject = flag('--connect-project');
  const connect = flag('--connect') || connectProject; // --connect-project implies --connect
  const r = await audit({ project, home, extra, connect, connectProject, without });
  if (json) console.log(JSON.stringify(r, null, 1));
  else {
    console.log(`at start: ${r.total} B ≈ ${r.tokens} tokens${without.length ? ` (without ${without.join(', ')})` : ''}`);
    for (const x of r.rows) console.log(`${x.bytes == null ? '      ?' : String(x.bytes).padStart(7)} B  ${x.kind.padEnd(7)} ${x.name}${x.tools ? ` · ${x.tools} tools` : ''}${x.note ? ` · ${x.note}` : ''}`);
    if (r.largest) console.log(`largest raw tool set: ${r.largest.server} (${r.largest.tools} tools, ≈ ${Math.round(r.largest.bytes / 4)} tokens in every session). ` +
      'If Main calls only a few of them, replace the server with one narrow command (a script or a skill) and measure again with --without.');
  }
}
