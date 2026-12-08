#!/usr/bin/env node
// PreToolUse hook (Bash, WebFetch and MCP tools): the autonomy line in code. Reads, builds and local edits run alone;
// anything others can see (push, repo, secret, issue, deploy, POST, upload) asks the human first;
// a few commands that cannot be undone are refused. Every ask/deny is logged to log/autonomy.jsonl
// (AUTONOMY_LOG overrides the path) as the decision, the reason, a sha256 prefix of the command and the program
// names only: never the raw command or MCP values, because a command line can hold a token.
// MCP tools and the host allowlist come from outward-tools.json next to this file, because an MCP tool
// that sends mail is as outward as `git push`, and a shell guard alone never sees it. An MCP tool asks unless its
// name says it only reads (outward-tools.json "readOnly"); a URL in a read that looks like it carries data still asks.
// Shell commands are lexed, not grepped: quote characters are removed from words (so "gi''t" is git), commands are
// split on ; && || | newlines and $( ), and each command word is judged after sudo/env/npx/xargs-style prefixes.
// A wrapper that hides the real command (sh -c, eval, | sh, base64 -d |, a variable or $( ) as the command word,
// running a script written in the same command) asks. Malformed input or a command over MAX_COMMAND characters asks,
// so a slow pattern can never time the hook out (a timed-out hook lets the call through).
// The lexer is exported for protect-guard.mjs and boundary-guard.mjs; run directly it is the hook.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_COMMAND = 20000;
export const SUB = '\u0000'; // stands in a word for the output of a command substitution
const MAX_DEPTH = 8;

// Judged on one command, normalised: prefixes removed, program as a bare name, words joined by single spaces.
const DENY = [
  [/^git push\b(?=.*\s(-[a-zA-Z]*f[a-zA-Z]*|--force\S*)(\s|$))(?=.*\b(main|master)\b)/, 'force-push rewrites shared history'],
  [/^git push\b.*\s\+\S*\b(main|master)\b/, 'force-push rewrites shared history'],
];
const ASK = [
  [/^git (push|send-email|subtree push|lfs push)\b/, 'push: others see it'],
  [/^git (-c \S*|config\b.*\s)(alias\.|core\.(sshcommand|pager|hookspath|fsmonitor|editor)|credential\.|url\.)/i, 'a git alias or command setting can run any command'],
  [/^gh repo (create|delete|edit|rename|archive|fork|unarchive|sync)\b/, 'repo change on GitHub'],
  [/^gh (secret|variable) (set|delete|remove)\b/, 'secret or variable change on GitHub'],
  [/^gh (issue|pr) (create|comment|close|reopen|edit|merge|review|delete|lock|ready)\b/, 'issue or PR others read'],
  [/^gh (workflow (run|enable|disable)|run (delete|cancel|rerun)|release (create|upload|delete|edit)|gist (create|edit|delete)|label (create|edit|delete|clone)|cache delete|ssh-key (add|delete))\b/, 'CI, release, gist or label change on GitHub'],
  [/^gh api\b.*\s(-[fF]|--(raw-)?field|--input|-X\s*(?!GET\b)\S|--method[=\s]+(?!GET\b)\S)/, 'GitHub API write'],
  [/^wrangler (deploy|secret|delete|publish|rollback|d1 execute\b.*--remote|kv key (put|delete)\b.*--remote|pages (deploy|publish)|versions (upload|deploy)|r2 object (put|delete))/, 'Cloudflare change'],
  [/^curl\b.*\s(-[a-zA-Z]*[dFT]|--data|--json|--form|--upload-file|--post|-X\s*(?!GET\b|HEAD\b)\S|--request[=\s]+(?!GET\b|HEAD\b)\S)/, 'HTTP write to a server'],
  [/^wget\b.*\s(--post-(data|file)|--body-(data|file)|--method[=\s]+(?!GET\b)\S)/, 'HTTP write to a server'],
  [/^(http|https|xh|xhs)\s+(-\S+\s+)*(POST|PUT|PATCH|DELETE)\b/i, 'HTTP write to a server'],
  [/^(npm|pnpm|yarn|bun)\b.*\s(publish|unpublish|deprecate|dist-tag|owner|access)(\s|$)/, 'package publish'],
  [/^(cargo publish|twine upload|gem push|poetry publish|uv publish|flit publish|hatch publish|mvn deploy|gradle publish|dotnet nuget push)\b/, 'package publish'],
  [/^(podman|docker) push\b/, 'image push'],
  [/^(scp|sftp|ftp|ssh|mosh|telnet|nc|ncat|netcat|socat)(\s|$)/, 'a connection to another machine'],
  [/^rsync\b.*\s[\w.@-]+:/, 'a copy to another machine (host: or rsync://)'],
  [/^vercel(\s|$)(?!(dev|build|pull|ls|list|logs|inspect|whoami|help|env ls)\b)/, 'Vercel deploy or change'],
  [/^netlify (deploy|sites:create|sites:delete|env:set|api)\b/, 'Netlify deploy or change'],
  [/^aws \S+ (cp|sync|mv|rm|rb|mb)\b/, 'AWS storage change'],
  [/^aws \S+ (put|create|delete|update|deploy|invoke|send|publish|start|stop|terminate|run)(-|\s|$)/, 'AWS change'],
  [/^(gcloud|az)\b.*\s(create|delete|deploy|update|set|add|remove|upload|publish)(\s|$)/, 'cloud change'],
  [/^kubectl (apply|delete|create|replace|patch|edit|scale|rollout|set|label|annotate|drain|exec|cp|run)\b/, 'Kubernetes change'],
  [/^helm (install|upgrade|uninstall|delete|rollback)\b/, 'Kubernetes change'],
  [/^(terraform|tofu|pulumi) (apply|destroy|import|up|taint|force-unlock|state (rm|mv|push))\b/, 'infrastructure change'],
  [/^(open|xdg-open)\b.*\s[a-z][\w+.-]*:\/\//i, 'opens a link in the human\'s browser, which sends what the link carries'],
];

// A write sign in the raw command, quoted text included: inline scripts (node -e, python - <<EOF) live in quotes.
const WRITE_SIGN = /\b(POST|PUT|PATCH|DELETE)\b|--data\b|--json\b|--post-(data|file)\b|\.(post|put|patch)\s*[(]|\bmethod\s*[:=]/;
// Inline code (python -c, node -e, a heredoc fed to an interpreter) that reaches the network or runs commands.
const NET_SIGN = /\b(urlopen|urllib|requests|http\.client|httpx|aiohttp|socket|smtplib|ftplib|XMLHttpRequest|WebSocket|axios|net\.connect|tls\.connect)\b|\bfetch\s*[(]|\bhttps?\.(request|get)\b|['"](node:)?(https?|net|tls|dgram)['"]/;
const EXEC_SIGN = /\b(child_process|subprocess|execSync|spawnSync|execFileSync|os\.system|os\.popen|os\.exec\w*|Deno\.Command|Bun\.spawn)\b/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh']);
const INTERPRETERS = /^(python[\d.]*|node|nodejs|deno|bun|ruby|perl|php|lua|osascript)$/;
const INLINE_FLAG = /^(-c|-e|-E|-p|-r|--eval|--print|eval)$/;
// Prefixes that run the command after them; the value says which of their options take an argument.
const PREFIXES = {
  sudo: /^-[ugpChDrtU]$/, doas: /^-[uC]$/, env: /^-[uSC]$/, nice: /^-n$/, timeout: /^-[sk]$/, xargs: /^-[IdEnLPsa]$/,
  exec: /^-a$/, npx: /^(-p|--package)$/, ionice: /^-[cn]$/, nohup: null, time: null, command: null, builtin: null,
  stdbuf: null, caffeinate: null, bunx: null, pnpx: null, uvx: null, unbuffer: null, chronic: null,
  if: null, then: null, else: null, elif: null, do: null, while: null, until: null, '!': null, '{': null, '}': null,
};

// ---------------------------------------------------------------------------------------------------------------
// Lexer: one linear pass. Words lose their quote characters; $( ), backticks and <( ) become SUB in the word and their
// text is returned in `subs` to be judged on its own; heredoc bodies and here-strings are kept apart in `bodies`.

/** Index of the `)` closing a `(` whose content starts at i (quotes skipped), or src.length. */
function closeParen(src, i) {
  let depth = 1;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === "'") { const j = src.indexOf("'", i + 1); i = j < 0 ? src.length : j; }
    else if (c === '"') { for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === '\\') i++; }
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return src.length;
}

/** The end of a backtick substitution whose content starts at i. */
function closeTick(src, i) {
  for (; i < src.length; i++) { if (src[i] === '\\') i++; else if (src[i] === '`') return i; }
  return src.length;
}

/** $'...' with its escapes decoded (\x67 is g): text and the index of the closing quote. */
function ansiQuote(src, i) {
  let s = '';
  for (; i < src.length && src[i] !== "'"; i++) {
    if (src[i] !== '\\') { s += src[i]; continue; }
    const m = /^(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|[\s\S])/.exec(src.slice(i + 1, i + 6));
    const e = m ? m[1] : '';
    s += /^[xu]/.test(e) && e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : /^[0-7]+$/.test(e) ? String.fromCharCode(parseInt(e, 8))
      : ({ n: '\n', t: '\t', r: '\r' })[e] ?? e;
    i += e.length;
  }
  return [s, i];
}

export function lex(src) {
  const segs = [];
  const subs = [];
  const ariths = [];
  const here = [];
  const n = src.length;
  const fresh = (pipedIn) => ({ words: [], redirs: [], bodies: [], pipedIn, pipedOut: false });
  let seg = fresh(false);
  let word = null;
  let redir = null;
  const add = (s) => { word = (word ?? '') + s; };
  const endWord = () => {
    if (word === null) return;
    if (redir === '<<' || redir === '<<-') { here.push({ seg, delim: word, strip: redir === '<<-' }); seg.redirs.push({ op: '<<', target: word }); }
    else if (redir === '<<<') { seg.bodies.push(word); seg.redirs.push({ op: '<<<', target: '' }); }
    else if (redir) seg.redirs.push({ op: redir, target: word });
    else seg.words.push(word);
    word = null;
    redir = null;
  };
  const endSeg = (pipe) => {
    endWord();
    redir = null;
    seg.pipedOut = pipe;
    if (seg.words.length || seg.redirs.length) segs.push(seg);
    seg = fresh(pipe);
  };
  // At a newline: the bodies of the heredocs opened on the line just ended. Returns the index of the last newline read.
  const bodies = (i) => {
    while (here.length) {
      const h = here.shift();
      const lines = [];
      let start = i + 1;
      while (start < n) {
        let end = src.indexOf('\n', start);
        if (end < 0) end = n;
        const line = src.slice(start, end);
        i = end;
        start = end + 1;
        if ((h.strip ? line.replace(/^\t+/, '') : line).trim() === h.delim) break;
        lines.push(line);
      }
      if (start >= n) i = n;
      h.seg.bodies.push(lines.join('\n'));
    }
    return i;
  };
  // $(( )) at i: a number, but a $( ) or backtick inside it still runs, so its text goes to `ariths` to be searched.
  const arith = (i) => {
    const j = closeParen(src, i + 3);
    ariths.push(src.slice(i + 3, j));
    add('0');
    return Math.min(n, j + 1);
  };
  for (let i = 0; i < n; i++) {
    const c = src[i];
    if (c === '\n') { endSeg(false); i = bodies(i); }
    else if (c === ' ' || c === '\t' || c === '\r') endWord();
    else if (c === '#' && word === null) { const j = src.indexOf('\n', i); i = (j < 0 ? n : j) - 1; }
    else if (c === '\\') { if (src[i + 1] !== '\n') add(src[i + 1] ?? ''); i++; }
    else if (c === "'") { const j = src.indexOf("'", i + 1); const end = j < 0 ? n : j; add(src.slice(i + 1, end)); i = end; }
    else if (c === '"') {
      add('');
      for (i++; i < n && src[i] !== '"'; i++) {
        const d = src[i];
        if (d === '\\' && '"\\$`\n'.includes(src[i + 1] ?? '')) { if (src[i + 1] !== '\n') add(src[i + 1]); i++; }
        else if (d === '$' && src.startsWith('((', i + 1)) i = arith(i);
        else if (d === '$' && src[i + 1] === '(') { const j = closeParen(src, i + 2); subs.push(src.slice(i + 2, j)); add(SUB); i = j; }
        else if (d === '`') { const j = closeTick(src, i + 1); subs.push(src.slice(i + 1, j)); add(SUB); i = j; }
        else add(d);
      }
    }
    else if (c === '`') { const j = closeTick(src, i + 1); subs.push(src.slice(i + 1, j)); add(SUB); i = j; }
    else if (c === '$' && src.startsWith('((', i + 1)) i = arith(i);
    else if ((c === '$' || c === '<' || c === '>') && src[i + 1] === '(') {
      if (c !== '$') endWord();
      const j = closeParen(src, i + 2);
      subs.push(src.slice(i + 2, j));
      add(SUB);
      i = j;
    }
    else if (c === '$' && src[i + 1] === "'") { const [s, j] = ansiQuote(src, i + 2); add(s); i = j; }
    else if (c === '&' && src[i + 1] === '>') { endWord(); redir = src[i + 2] === '>' ? '>>' : '>'; i += src[i + 2] === '>' ? 2 : 1; }
    else if (c === '|' || c === '&' || c === ';' || c === '(' || c === ')') {
      const pipe = c === '|' && src[i + 1] !== '|';
      if ((c === '|' || c === '&' || c === ';') && src[i + 1] === c) i++;
      else if (pipe && src[i + 1] === '&') i++;
      endSeg(pipe);
    }
    else if (c === '>' || c === '<') {
      if (word !== null && /^\d+$/.test(word)) word = null;
      else endWord();
      const two = src.slice(i, i + 3);
      const op = two === '<<<' ? '<<<' : two === '<<-' ? '<<-' : /^(<<|<>|>>|>\||>&|<&)/.exec(two)?.[0] ?? c;
      i += op.length - 1;
      redir = op;
    }
    else add(c);
  }
  endSeg(false);
  return { segs, subs, ariths };
}

// ---------------------------------------------------------------------------------------------------------------

/** A command's words with leading assignments and runner prefixes (sudo, env, npx, xargs, then, ...) removed. */
export function command(words) {
  let w = words.slice();
  for (let rounds = 0; rounds < 20; rounds++) {
    while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) w.shift();
    const p = basename(w[0] ?? '');
    if (/^(npm|pnpm|yarn|bun)$/.test(p) && /^(exec|dlx|x)$/.test(w[1] ?? '')) w = w.slice(2);
    else if (Object.hasOwn(PREFIXES, p)) w.shift();
    else break;
    while (w.length && w[0].startsWith('-')) {
      const o = w.shift();
      if (o === '--') break;
      if (PREFIXES[p]?.test(o)) w.shift();
    }
    if ((p === 'timeout' || p === 'nice') && /^[\d+-]/.test(w[0] ?? '')) w.shift();
  }
  return w;
}

/** The lines the rules read for one git call: global options dropped, each -c setting as its own `git -c` line. */
function gitLines(w) {
  const out = [];
  let i = 1;
  for (; i < w.length && w[i].startsWith('-'); i++) {
    if (w[i] === '-c') out.push(`git -c ${w[++i] ?? ''}`);
    else if (/^(-C|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)$/.test(w[i])) i++;
  }
  out.push(['git', ...w.slice(i)].join(' '));
  return out;
}

const ROOT_OR_HOME = /^(~|\$HOME|\$\{HOME\})?\/*(\.\*|\.|\*)?$/;

/** rm that is recursive (any flag cluster with r/R, or --recursive) on /, /*, ~, ~/, $HOME. */
function wipesDisk(w) {
  if (basename(w[0] ?? '') !== 'rm') return false;
  let recursive = false;
  let options = true;
  const targets = [];
  for (const a of w.slice(1)) {
    if (options && a === '--') options = false;
    else if (options && a === '--recursive') recursive = true;
    else if (options && /^-[a-zA-Z]+$/.test(a)) recursive ||= /[rR]/.test(a);
    else if (!(options && a.startsWith('--'))) targets.push(a);
  }
  return recursive && targets.some((t) => t !== '' && ROOT_OR_HOME.test(t));
}

/** Why a URL looks like it carries data out (a variable or substitution, a long query or segment, an encoded blob). */
export function exfilUrl(raw) {
  if (typeof raw !== 'string') return 'the URL is not text';
  if (/[$`]/.test(raw) || raw.includes(SUB)) return 'a URL built from a variable or command output can carry data out';
  let u;
  try { u = new URL(raw); } catch { return 'the URL does not parse'; }
  if (u.search.length > 101 || u.pathname.split('/').some((s) => s.length > 100)) return 'a long query or path segment can carry data out';
  const text = u.pathname + u.search + u.hash;
  const blobs = text.match(/[A-Za-z0-9+/=_%-]{41,}/g) ?? [];
  if (/[0-9a-f]{41,}/i.test(text) || blobs.some((b) => /[A-Z]/.test(b) && /[a-z]/.test(b) && /\d/.test(b))) return 'an encoded blob in a URL can carry data out';
  return null;
}

function judgeCode(code, config) {
  if (EXEC_SIGN.test(code)) return { decision: 'ask', reason: 'an inline script that runs other commands' };
  if (!NET_SIGN.test(code)) return null;
  const hosts = [...code.matchAll(/\bhttps?:\/\/([a-z0-9.-]+|\[[0-9a-f:]+\])/gi)].map((m) => m[1].toLowerCase());
  const unknown = hosts.find((h) => !config.writeHosts.includes(h));
  if (hosts.length && !unknown) return null;
  return { decision: 'ask', reason: `an inline script that reaches ${unknown ?? 'the network'}, not on the write allowlist` };
}

const RANK = { deny: 2, ask: 1 };
const worst = (a, b) => ((RANK[b?.decision] ?? 0) > (RANK[a?.decision] ?? 0) ? b : a);

/** One command of a lexed line. `ctx.written`: paths this line wrote before this command. */
function judgeSegment(seg, ctx, config, depth) {
  const w = command(seg.words);
  if (!w.length) return null;
  const first = w[0];
  if (first.includes(SUB) || first.startsWith('$')) return { decision: 'ask', reason: 'the command word comes from a variable or a command substitution' };
  const prog = basename(first);
  const args = w.slice(1);
  const operands = args.filter((a) => !a.startsWith('-'));
  const wasWritten = (p) => p !== undefined && ctx.written.has(p.replace(/^\.\//, ''));
  const stdinIsCode = !operands.length || operands[0] === '-' || operands[0] === '/dev/stdin';
  const fedCode = seg.pipedIn || seg.redirs.some((r) => r.op === '<' || r.op === '<<' || r.op === '<<<');
  if (wasWritten(first)) return { decision: 'ask', reason: 'runs a script written in the same command' };
  if (prog === 'eval') return worst({ decision: 'ask', reason: 'eval runs text as a command' }, judgeShell(args.join(' '), config, depth + 1));
  if (prog === 'alias' && args.some((a) => a.includes('='))) return { decision: 'ask', reason: 'an alias hides the command it runs' };
  if ((prog === 'source' || prog === '.') && (wasWritten(operands[0]) || stdinIsCode || operands[0].includes(SUB))) return { decision: 'ask', reason: 'sources a script written in the same command' };
  if (SHELLS.has(prog)) {
    const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    if (c >= 0) return worst({ decision: 'ask', reason: `${prog} -c runs a command string` }, judgeShell(args[c + 1] ?? '', config, depth + 1));
    if (stdinIsCode && fedCode) return { decision: 'ask', reason: `${prog} reads commands from a pipe or heredoc` };
    if (wasWritten(operands[0]) || operands[0]?.includes(SUB)) return { decision: 'ask', reason: 'runs a script written in the same command' };
  }
  if (INTERPRETERS.test(prog)) {
    const f = args.findIndex((a) => INLINE_FLAG.test(a));
    if (f >= 0) return judgeCode(args[f + 1] ?? '', config);
    if (stdinIsCode && seg.pipedIn) return { decision: 'ask', reason: `code piped into ${prog}` };
    if (stdinIsCode && seg.bodies.length) return judgeCode(seg.bodies.join('\n'), config);
    if (wasWritten(operands[0])) return { decision: 'ask', reason: 'runs a script written in the same command' };
  }
  if ((prog === 'base64' && args.some((a) => /^(-d|-D|--decode)$/.test(a))) || (prog === 'xxd' && args.includes('-r'))) {
    if (seg.pipedOut) return { decision: 'ask', reason: 'decoded text piped into another command' };
  }
  if (prog === 'find') {
    const x = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
    if (x >= 0) {
      const end = args.findIndex((a, k) => k > x && (a === ';' || a === '+'));
      return judgeSegment({ words: args.slice(x + 1, end < 0 ? undefined : end), redirs: [], bodies: [], pipedIn: false, pipedOut: false }, ctx, config, depth);
    }
  }
  if (wipesDisk(w)) return { decision: 'deny', reason: 'deletes a whole disk or home folder' };
  const lines = prog === 'git' ? gitLines([prog, ...args]) : [[prog, ...args].join(' ')];
  let verdict = null;
  for (const line of lines) {
    const deny = DENY.find(([re]) => re.test(line));
    if (deny) return { decision: 'deny', reason: deny[1] };
    const ask = ASK.find(([re]) => re.test(line));
    if (ask) verdict ??= { decision: 'ask', reason: ask[1] };
  }
  if (verdict) return verdict;
  if (/^(curl|wget|http|https|xh|xhs)$/.test(prog)) {
    for (const a of args) {
      const why = a.includes(SUB) ? 'a URL built from command output can carry data out' : /^[a-z][\w+.-]*:\/\//i.test(a) ? exfilUrl(a) : null;
      if (why) return { decision: 'ask', reason: why };
    }
  }
  return null;
}

/** Paths a command writes by redirection, tee, cp/mv/install/ln destination or chmod (to catch "write, then run"). */
function written(seg) {
  const out = seg.redirs.filter((r) => /^(>|>>|>\||<>)$/.test(r.op)).map((r) => r.target);
  const w = command(seg.words);
  const operands = w.slice(1).filter((a) => !a.startsWith('-'));
  const prog = basename(w[0] ?? '');
  if (prog === 'tee' || prog === 'chmod') out.push(...operands);
  if (/^(cp|mv|install|ln)$/.test(prog) && operands.length) out.push(operands.at(-1));
  return out.map((p) => p.replace(/^\.\//, ''));
}

/** The command substitutions inside $(( )) text, judged as commands; the arithmetic itself runs nothing. */
function judgeArith(text, config, depth) {
  if (depth > MAX_DEPTH) return { decision: 'ask', reason: 'commands nested too deep to check' };
  const { subs, ariths } = lex(text);
  let verdict = null;
  for (const s of subs) verdict = worst(verdict, judgeShell(s, config, depth + 1));
  for (const a of ariths) verdict = worst(verdict, judgeArith(a, config, depth + 1));
  return verdict;
}

export function judgeShell(cmd, config, depth = 0) {
  if (typeof cmd !== 'string') return { decision: 'ask', reason: 'the command is not text' };
  if (cmd.length > MAX_COMMAND) return { decision: 'ask', reason: `a command over ${MAX_COMMAND} characters is too long to check` };
  if (depth > MAX_DEPTH) return { decision: 'ask', reason: 'commands nested too deep to check' };
  const { segs, subs, ariths } = lex(cmd);
  const ctx = { written: new Set() };
  let verdict = null;
  for (const seg of segs) {
    verdict = worst(verdict, judgeSegment(seg, ctx, config, depth));
    for (const p of written(seg)) ctx.written.add(p);
  }
  for (const s of subs) verdict = worst(verdict, judgeShell(s, config, depth + 1));
  for (const a of ariths) verdict = worst(verdict, judgeArith(a, config, depth + 1));
  if (verdict) return verdict;
  // Third route: a write to a host nobody listed, even from an inline script no pattern above knows.
  if (WRITE_SIGN.test(cmd)) {
    const hosts = [...cmd.matchAll(/\bhttps?:\/\/([a-z0-9.-]+|\[[0-9a-f:]+\])/gi)].map((m) => m[1].toLowerCase());
    const unknown = hosts.find((h) => !config.writeHosts.includes(h));
    if (unknown) return { decision: 'ask', reason: `HTTP write to ${unknown}, a host not on the write allowlist` };
  }
  return null;
}

/** Program names of a command line, for the log (no arguments, nothing token-shaped). */
export function programs(cmd) {
  if (typeof cmd !== 'string' || cmd.length > MAX_COMMAND) return [];
  const names = lex(cmd).segs.map((s) => basename(command(s.words)[0] ?? ''));
  return [...new Set(names.filter((p) => /^[A-Za-z][\w.+-]{0,31}$/.test(p)))];
}

// Unreadable config fails closed: every MCP tool asks and no host is trusted for writes.
export function loadConfig() {
  try {
    const c = JSON.parse(readFileSync(new URL('./outward-tools.json', import.meta.url), 'utf8'));
    return {
      tools: (c.tools ?? []).map((t) => [new RegExp(t.pattern, 'i'), t.why, t.decision ?? 'ask']),
      readOnly: c.readOnly?.pattern ? new RegExp(c.readOnly.pattern, 'i') : null,
      writeHosts: c.writeHosts ?? [],
    };
  } catch {
    return { tools: [[/^mcp__/, 'outward-tools.json is unreadable, so every MCP tool asks', 'ask']], readOnly: null, writeHosts: [] };
  }
}

export function judgeTool(name, input, config) {
  const hit = config.tools.find(([re]) => re.test(name));
  if (hit) return { decision: hit[2] === 'deny' ? 'deny' : 'ask', reason: hit[1] };
  const verb = name.split('__').at(-1);
  if (!config.readOnly?.test(verb)) return { decision: 'ask', reason: 'an MCP tool not known to be read-only' };
  for (const v of Object.values(input ?? {})) {
    const why = typeof v === 'string' && /^[a-z][\w+.-]*:\/\//i.test(v) ? exfilUrl(v) : null;
    if (why) return { decision: 'ask', reason: why };
  }
  return null;
}

export function judgeFetch(input) {
  const why = exfilUrl(input?.url);
  return why ? { decision: 'ask', reason: why } : null;
}

const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

function decide(call, config) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return { decision: 'ask', reason: 'the hook input is not a JSON object' };
  const tool = call.tool_name ?? 'Bash';
  if (tool === 'Bash') return judgeShell(call.tool_input?.command, config);
  if (tool === 'WebFetch') return judgeFetch(call.tool_input);
  return judgeTool(String(tool), call.tool_input, config);
}

function main(raw) {
  let call;
  try { call = JSON.parse(raw); } catch { call = null; }
  const verdict = decide(call, loadConfig());
  if (!verdict) return;
  const { decision, reason } = verdict;
  const log = process.env.AUTONOMY_LOG ?? join(process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), 'log', 'autonomy.jsonl');
  if (log !== '/dev/null') {
    const tool = call?.tool_name ?? 'Bash';
    const what = tool === 'Bash' ? { sha: sha(call?.tool_input?.command ?? raw), programs: programs(call?.tool_input?.command) }
      : tool === 'WebFetch' ? { host: (() => { try { return new URL(call.tool_input.url).host; } catch { return null; } })() }
      : { keys: Object.keys(call?.tool_input ?? {}).slice(0, 20) };
    try {
      mkdirSync(dirname(log), { recursive: true });
      appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), decision, reason, tool: String(tool).slice(0, 120), ...what }) + '\n');
    } catch {}
  }
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: `Outward guard: ${reason}. ${decision === 'ask' ? 'The human decides; one yes covers this one action.' : 'Refused: cannot be undone.'}`,
    },
  }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = '';
  process.stdin.on('data', (d) => (input += d)).on('end', () => main(input));
}
