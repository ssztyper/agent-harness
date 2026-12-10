#!/usr/bin/env node
// One core, thin adapters: the hooks in this folder speak Claude Code's hook JSON, and this script translates for
// another agent CLI so the same guards decide there. It never judges anything itself.
//   node hooks/adapt.mjs codex <PreToolUse|PostToolUse|Stop> <hook script> [<hook script>...]
// Codex: stdin is Codex's hook JSON (tool_name, tool_input, cwd, session_id, transcript_path). Its shell tool already
// arrives as Bash {command}; an apply_patch call is split into one Write (Add File) or Edit (Update/Delete/Move) per
// file the patch names, so file guards see each path. Each script runs only on the tools its matcher in
// .claude/settings.json names for this event (one definition for both CLIs; a script not wired there runs on every
// call). The strictest answer wins.
// Codex has no "ask" (it rejects permissionDecision:ask), so ask becomes deny with the reason, telling the agent to
// ask its human: a call the core would hold for a person never runs alone.
// Fail closed: a hook that crashes, times out or prints what cannot be read denies the call (PreToolUse) and is
// reported (PostToolUse, Stop), because a guard that did not run must not look like one that said yes.
// Output: PreToolUse prints Codex's deny JSON or nothing; PostToolUse prints additionalContext or nothing; Stop
// prints the block reason on stderr and exits 2, the way Codex continues a turn.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const [harness, event, ...scripts] = process.argv.slice(2);
const usage = () => { console.error('usage: adapt.mjs codex <PreToolUse|PostToolUse|Stop> <hook script>...'); process.exit(2); };
if (harness !== 'codex' || !['PreToolUse', 'PostToolUse', 'Stop'].includes(event) || !scripts.length) usage();

/** The files an apply_patch body names, each with the Claude Code tool that would make that change. */
function patchFiles(patch) {
  const out = [];
  for (const m of String(patch).matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    const path = (m[2] ?? m[3]).trim();
    out.push({ tool: m[1] === 'Add' ? 'Write' : 'Edit', path });
  }
  return out;
}

/** Codex's call as one or more Claude Code calls for the core hooks. */
function toCore(call) {
  const base = { session_id: call.session_id, transcript_path: call.transcript_path ?? undefined, cwd: call.cwd, hook_event_name: event };
  if (event === 'Stop') return [{ ...base, stop_hook_active: call.stop_hook_active ?? false }];
  if (call.tool_name !== 'apply_patch') return [{ ...base, tool_name: call.tool_name, tool_input: call.tool_input ?? {}, tool_response: call.tool_response }];
  const body = typeof call.tool_input === 'string' ? call.tool_input : Object.values(call.tool_input ?? {}).find((v) => typeof v === 'string' && v.includes('*** Begin Patch')) ?? '';
  const files = patchFiles(body);
  if (!files.length) return null; // a patch nobody can read is not let through as "touches nothing"
  return files.map((f) => ({ ...base, tool_name: f.tool, tool_input: { file_path: isAbsolute(f.path) ? f.path : join(call.cwd || ROOT, f.path) } }));
}

// The Claude Code matcher of each hook script for this event, read from the project's settings.
const matchers = (() => {
  const out = new Map();
  try {
    const groups = JSON.parse(readFileSync(join(ROOT, '.claude', 'settings.json'), 'utf8')).hooks?.[event] ?? [];
    for (const g of groups) for (const h of g.hooks ?? []) {
      const m = String(h.command ?? '').match(/\/(hooks\/[\w.-]+\.mjs)/);
      if (m) out.set(m[1], [...(out.get(m[1]) ?? []), g.matcher ? new RegExp(`^(?:${g.matcher})$`) : /.*/]);
    }
  } catch {}
  return out;
})();
const applies = (script, tool) => {
  const key = script.replace(/^.*?(hooks\/[\w.-]+\.mjs)$/, '$1');
  const res = matchers.get(key);
  return !res || res.some((re) => re.test(tool ?? ''));
};

function runHook(script, payload) {
  const path = isAbsolute(script) ? script : join(ROOT, script);
  const r = spawnSync(process.execPath, [path], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 30_000, env: { ...process.env, CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR || ROOT } });
  if (r.error || r.status !== 0) return { failed: `${script} did not run (${r.error?.code ?? `exit ${r.status}`})` };
  const text = r.stdout.trim();
  if (!text) return {};
  try { return { out: JSON.parse(text) }; } catch { return { failed: `${script} printed output that is not JSON` }; }
}

let call;
try { call = JSON.parse(readFileSync(0, 'utf8')); } catch { call = null; }

if (event === 'PreToolUse') {
  const deny = (reason) => { console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })); process.exit(0); };
  const calls = call && toCore(call);
  if (!calls) deny(call ? 'agent-harness: the apply_patch body names no file the guards can check, so it is blocked.' : 'agent-harness: the hook input was not JSON, so the call is blocked.');
  const asks = [];
  for (const c of calls) for (const s of scripts.filter((x) => applies(x, c.tool_name))) {
    const r = runHook(s, c);
    if (r.failed) deny(`agent-harness: ${r.failed}, so the call is blocked (fail closed).`);
    const o = r.out?.hookSpecificOutput;
    const d = o?.permissionDecision ?? (r.out?.decision === 'block' ? 'deny' : undefined);
    const why = o?.permissionDecisionReason ?? r.out?.reason ?? 'no reason given';
    if (d === 'deny') deny(why);
    if (d === 'ask') asks.push(why);
  }
  if (asks.length) deny(`${asks.join(' | ')} — Codex hooks cannot ask, so this is blocked: tell your human what you want to run and why; they run it or change the rule.`);
  process.exit(0);
}

if (event === 'PostToolUse') {
  const notes = [];
  for (const c of call ? toCore(call) ?? [] : []) for (const s of scripts.filter((x) => applies(x, c.tool_name))) {
    const r = runHook(s, c);
    if (r.failed) notes.push(`agent-harness: ${r.failed}`);
    const ctx = r.out?.hookSpecificOutput?.additionalContext;
    if (ctx) notes.push(ctx);
  }
  if (notes.length) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: [...new Set(notes)].join('\n') } }));
  process.exit(0);
}

// Stop: the first hook that blocks continues the turn with its reason.
for (const c of call ? toCore(call) : []) for (const s of scripts) {
  const r = runHook(s, c);
  if (r.out?.decision === 'block') { process.stderr.write(`${r.out.reason ?? 'a stop hook asked to continue'}\n`); process.exit(2); }
}
process.exit(0);
