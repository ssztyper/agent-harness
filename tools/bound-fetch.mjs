#!/usr/bin/env node
// Secrets bound to hosts in code. A request names a secret as {{NAME}} in a header; boundFetch fills it
// only when the URL's host is listed for that NAME, never in the URL or body, and never follows a redirect
// with it. A document or a model that asks to send a key to a new host gets a refusal, not a request,
// because a prompt that says "only send keys to the API" is advice, and a redirect or a manual can move it.
// module: import { boundFetch } from './bound-fetch.mjs';
//         await boundFetch(url, { headers: { Authorization: 'Bearer {{API_KEY}}' } }, { hosts: 'secret-hosts.json' })
//         values come from process.env (or opts.env); secret values are masked in every error.
// A host entry binds its port too: "api.example.com" allows only the scheme's default port, "127.0.0.1:8787" only 8787
// ("[::1]:8787" or "::1" for IPv6), because another port on the same name can be another service.
// cli:    node tools/bound-fetch.mjs --check <NAME> <url> --hosts <secret-hosts.json>
//         answers without network: exit 0 when NAME may go to that host, 3 when it is refused, 2 bad input.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REF = /\{\{([A-Z0-9_]+)\}\}/g;

const DEFAULT_PORT = { 'https:': '443', 'http:': '80' };

// A host entry as { hostname, port }: port '' means the scheme's default only. null when it is not a bare host[:port].
export function parseEntry(entry) {
  if (typeof entry !== 'string' || !entry || entry.includes('*')) return null;
  const e = entry.toLowerCase();
  const bare = (e.match(/:/g) ?? []).length > 1 && !e.startsWith('[') ? `[${e}]` : e;  // a bare IPv6 address
  const m = bare.match(/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/);
  return m ? { hostname: m[1], port: m[2] ?? '' } : null;
}

// hosts file: { "API_KEY": ["api.example.com", "127.0.0.1:8787"] }. Exact host names only: a wildcard is how keys leak.
export function loadHosts(file) {
  const hosts = JSON.parse(readFileSync(file, 'utf8'));
  for (const [name, list] of Object.entries(hosts)) {
    if (name.startsWith('_')) continue; // comments
    if (!Array.isArray(list) || list.some((h) => !parseEntry(h))) {
      throw new Error(`hosts ${file}: ${name} must be a list of exact host names, each with an optional :port`);
    }
  }
  return hosts;
}

// Whether the URL's host and port are the ones an entry names: an entry without a port allows the default port only.
function allows(entry, u) {
  const e = parseEntry(entry);
  if (!e || e.hostname !== u.hostname) return false;
  return e.port ? (u.port || DEFAULT_PORT[u.protocol]) === e.port : u.port === '';
}

// Why a secret may not go to a URL, or null when it may.
export function refusal(hosts, name, url) {
  let u;
  try { u = new URL(url); } catch { return `not a URL: ${url}`; }
  const listed = hosts[name];
  if (!Array.isArray(listed)) return `${name} is not bound to any host`;
  if (!listed.some((h) => allows(h, u))) return `${name} is not bound to ${u.host} (bound: ${listed.join(', ') || 'none'})`;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);  // URL keeps the brackets of an IPv6 host
  if (u.protocol !== 'https:' && !local) return `${name} only travels over https, got ${u.protocol}`;
  return null;
}

export async function boundFetch(url, init = {}, opts = {}) {
  const hosts = typeof opts.hosts === 'string' ? loadHosts(opts.hosts) : opts.hosts ?? {};
  const env = opts.env ?? process.env;
  const doFetch = opts.fetch ?? fetch;
  const outside = `${url} ${typeof init.body === 'string' ? init.body : ''}`;
  const misplaced = [...outside.matchAll(REF)].map((m) => m[1]);
  if (misplaced.length) throw new Error(`refuse: secret references belong in headers only, found {{${misplaced[0]}}} in the URL or body`);
  const values = [];
  const headers = {};
  for (const [key, raw] of Object.entries(init.headers ?? {})) {
    headers[key] = String(raw).replace(REF, (_, name) => {
      const why = refusal(hosts, name, url);
      if (why) throw new Error(`refuse: ${why}`);
      const value = env[name];
      if (!value) throw new Error(`refuse: ${name} is not set`);
      values.push(value);
      return value;
    });
  }
  // Each value also as an error may print it: URL-encoded, base64 and base64url (with and without padding), longest first.
  const forms = values.flatMap((v) => {
    const b64 = Buffer.from(v).toString('base64');
    return [v, encodeURIComponent(v), b64, b64.replace(/=+$/, ''), Buffer.from(v).toString('base64url')];
  }).sort((a, b) => b.length - a.length);  // every value is non-empty (an unset one is refused), so is every form
  const mask = (s) => forms.reduce((t, v) => t.split(v).join('<masked>'), String(s));
  try {
    const res = await doFetch(url, { ...init, headers, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`refuse: ${res.status} redirect to ${res.headers?.get?.('location') ?? '?'} is not followed with a secret`);
    }
    return res;
  } catch (e) {
    throw new Error(mask(e.message));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--check');
  const hostsAt = args.indexOf('--hosts');
  const [name, url] = at >= 0 ? args.slice(at + 1, at + 3) : [];
  if (!name || !url || hostsAt < 0 || !args[hostsAt + 1]) {
    console.error('usage: node tools/bound-fetch.mjs --check <NAME> <url> --hosts <secret-hosts.json>');
    process.exit(2);
  }
  let hosts;
  try { hosts = loadHosts(args[hostsAt + 1]); } catch (e) { console.error(e.message); process.exit(2); }
  const why = refusal(hosts, name, url);
  console.log(why ? `refuse: ${why}` : `ok: ${name} may go to ${new URL(url).host}`);
  process.exit(why ? 3 : 0);
}
