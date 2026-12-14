#!/usr/bin/env node
// A check that needs the OS wall of factory/sealed.mjs proves what is right for the machine it runs on. With a working
// wall it runs the command and passes its output and exit code through unchanged. Without one the right behaviour is
// the refusal: exit 3, "cannot enforce the wall" (or "case commands need the wall"), nothing run and no sealed text
// printed (--absent names what must not appear); it then says out loud that it checked the refusal path instead,
// because a skipped wall check that prints nothing looks exactly like a passed one. SEALED_REQUIRE_WALL=1 (CI sets it)
// turns a missing wall into a failure, so a machine that is supposed to have one cannot quietly lose it.
// SEALED_NO_WALL=1 is the only way to pretend a machine has no wall; nothing here can pretend one exists. It removes the
// wall, and a sealed result made without it is recorded as unwalled and is not key 1 (factory/two-keys.mjs).
//   node factory/wall-case.mjs [--absent <text>]... -- <cmd...>
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { wallWorks } from './sealed.mjs';
import { wallDirs } from './two-keys.mjs';

/** What sealed.mjs prints when it refuses for lack of a wall. */
export const NO_WALL = /cannot enforce the wall|case commands need the wall/;
export const LOUD = 'no OS wall here: checked the refusal path instead';
export const required = () => process.env.SEALED_REQUIRE_WALL === '1';
export const REQUIRED_MSG = 'SEALED_REQUIRE_WALL=1 but this machine has no OS wall (no sandbox-exec, no working bwrap): the wall checks did NOT run';

/** Why a run on a wall-less machine is not the right refusal, or '' when it is. */
export function refusalProblem(code, out, absent = []) {
  if (required()) return REQUIRED_MSG;
  if (code !== 3) return `expected exit 3 (refused for lack of a wall), got ${code}`;
  if (!NO_WALL.test(out)) return 'the refusal does not say the wall cannot be enforced';
  const seen = absent.find((s) => out.includes(s));
  return seen ? `refused, yet the output holds ${JSON.stringify(seen)}` : '';
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const all = process.argv.slice(2);
  const cut = all.indexOf('--');
  const opts = cut >= 0 ? all.slice(0, cut) : [];
  const cmd = cut >= 0 ? all.slice(cut + 1) : all;
  const absent = opts.flatMap((o, i) => (o === '--absent' && opts[i + 1] != null ? [opts[i + 1]] : []));
  if (!cmd.length) { console.log('usage: wall-case.mjs [--absent <text>]... -- <cmd...>'); process.exit(2); }
  const walled = wallWorks(wallDirs());
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
  if (walled) process.exitCode = r.status ?? 1;
  else {
    const why = refusalProblem(r.status, out, absent);
    console.log(why ? `✗ wall case: ${why}` : LOUD);
    process.exitCode = why ? 1 : 0;
  }
}
