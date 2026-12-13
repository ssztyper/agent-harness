#!/usr/bin/env node
// Prints riskFlags() for a fixture pair <name>.ns (git diff --name-status) and <name>.patch (git diff), as
// "severity code file" lines, so the evals check the pure function without a git repo. <name>.base.json and
// <name>.head.json, when present, are the two sides of package.json (riskFlags' manifests option).
//   node evals/fixtures/card/flags.mjs <name> [edits glob,...]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { riskFlags } from '../../../tools/review-card.mjs';

const [name, edits = ''] = process.argv.slice(2);
const dir = join(import.meta.dirname, 'flags');
const f = (ext) => { try { return readFileSync(join(dir, `${name}.${ext}`), 'utf8'); } catch { return ''; } };
const side = (s) => f(`${s}.json`) || null;
const manifests = side('base') || side('head') ? { 'package.json': { base: side('base'), head: side('head') } } : {};
const out = riskFlags(f('ns'), f('patch'), edits.split(',').filter(Boolean), { manifests });
for (const x of out) console.log(`${x.severity} ${x.code} ${x.file}`);
console.log(`flags=${out.length}`);
