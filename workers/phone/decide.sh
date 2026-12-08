#!/usr/bin/env bash
# Ask the human a question on their phone (Moshi) and print the chosen option; the caller blocks until they answer.
# For agents and scripts on an always-on box: a decision with buttons instead of a chat message, a mail or a code.
# usage: workers/phone/decide.sh [--timeout 60m] [--source name] [--url <link>] [--check "<cmd>"] "<question>" <option> <option> [...]
#   --url    the page where the human acts; sent with the full question as an inbox notification and kept for
#            `links.sh`, because cards cannot open or copy links
#   --check  a command that must exit 0 after the FIRST option is chosen (e.g. "the key is in vars.json", "the decision
#            is saved"); when it fails the card comes back once more, saying what is still missing, because a
#            Ready pressed too early proves nothing
#   --grant "<policy.json> <act> <fp>"   when the FIRST option is chosen, record an approval for exactly that act and
#            fingerprint (tools/approve.mjs fingerprint) under the policy's current revision, with --by <who> (default:
#            the phone) and --ttl (default 15m), in <project>/log/approvals.jsonl (--approvals <file>); tools/outbox.mjs
#            --policy spends it once. The card names the act, fingerprint, policy revision and how long the yes lasts. The
#            yes must come from the real phone: MOSHI from the environment is refused here, the real moshi-hook is found
#            from the user's account (home from the password database, then the usual bin folders), and --grant is
#            refused when there is none. The yes reaches approve.mjs as a one-time token file (0600, 0700 folder).
# exit: 0 answered (choice on stdout) · 1 denied/cancelled · 3 timed out · 4 Moshi unreachable · 5 check still failing.
# Logged to log/decisions.jsonl.
set -uo pipefail
moshi_env=${MOSHI:-}
[ -x "$HOME/.local/bin/moshi-hook" ] && MOSHI=${MOSHI:-$HOME/.local/bin/moshi-hook}  # a user-owned copy can update itself
timeout=60m source=agent url="" check="" grant="" by=phone ttl=15m approvals=""
while [[ ${1:-} == --* ]]; do case $1 in
  --timeout) timeout=$2; shift 2 ;; --source) source=$2; shift 2 ;;
  --url) url=$2; shift 2 ;; --check) check=$2; shift 2 ;;
  --grant) grant=$2; shift 2 ;; --by) by=$2; shift 2 ;; --ttl) ttl=$2; shift 2 ;; --approvals) approvals=$2; shift 2 ;;
  *) echo "unknown flag $1"; exit 2 ;; esac; done
q=${1:?question}; shift
[ $# -ge 2 ] && [ $# -le 6 ] || { echo "give 2-6 options"; exit 2; }
dir=$(cd "$(dirname "$0")/.." && pwd); mkdir -p "$dir/log"
root=$(cd "$dir/.." && pwd)

real_moshi() {  # moshi-hook of this account, never from the environment
  local u h c; u=$(id -un) || return 1
  [[ $u =~ ^[A-Za-z0-9._-]+$ ]] || return 1
  h=$(eval "printf %s ~$u")
  for c in "$h/.local/bin/moshi-hook" /opt/homebrew/bin/moshi-hook /usr/local/bin/moshi-hook /usr/bin/moshi-hook; do
    [ -x "$c" ] && { printf %s "$c"; return 0; }
  done
  return 1
}
if [ -n "$grant" ]; then
  read -r g_policy g_act g_fp g_extra <<<"$grant"
  if [ ! -f "${g_policy:-}" ] || ! [[ ${g_act:-} =~ ^[A-Za-z0-9_.:-]+$ ]] || ! [[ ${g_fp:-} =~ ^[0-9a-f]{16}$ ]] || [ -n "${g_extra:-}" ]; then
    echo '--grant needs "<policy.json> <act> <16-hex fingerprint>" (tools/approve.mjs fingerprint)' >&2; exit 2
  fi
  [[ $ttl =~ ^[0-9]+[smh]?$ ]] || { echo "--ttl $ttl: expected e.g. 90s, 15m or 2h" >&2; exit 2; }
  g_rev=$(node -e 'const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!Number.isInteger(p.revision)) process.exit(1); console.log(p.revision)' "$g_policy" 2>/dev/null) \
    || { echo "--grant: $g_policy has no whole-number \"revision\"" >&2; exit 2; }
  real=$(real_moshi) || { echo '--grant: no moshi-hook in this account (~/.local/bin, /opt/homebrew/bin, /usr/local/bin, /usr/bin); an approval needs the real phone' >&2; exit 4; }
  if [ -n "$moshi_env" ] && [ "$moshi_env" != "$real" ]; then
    echo "--grant: MOSHI=$moshi_env is not used for approvals (the yes must come from the real phone); unset it" >&2; exit 2
  fi
  MOSHI=$real
  q="Approve $g_act $g_fp (policy rev $g_rev, valid $ttl): $q"
fi
# A card shows at most 256 characters (Moshi docs) and links open neither on cards nor in the inbox, so the full text
# and the link go to the inbox as a notification first, the link is kept for `links.sh` (the phone's terminal can open
# or copy it), and the card keeps a short form that fits.
full=$q; [ -n "$url" ] && full="$q
Copy this link into Safari:
$url"
if [ -n "$url" ]; then  # the Moshi terminal is the one place on the phone where a link can be tapped or copied
  printf '%s\t%s\t%s\n' "$(date +%H:%M)" "${q:0:60}" "$url" >> "$dir/log/links.txt"
fi
if [ ${#full} -gt 200 ] || [ -n "$url" ]; then
  "${MOSHI:-moshi-hook}" notify --source "$source" --title "Decision needed" "$full" >/dev/null 2>&1
  if [ -n "$url" ]; then q="${q:0:120}… (link: run 'links' in the Moshi terminal)"; else q="${q:0:140}… (details in inbox)"; fi
fi

ask() {  # $1 = question; sets choice and rc
  # Multiple-choice cards can fail in the phone app; yes/no cards work. Until a newer
  # moshi-hook is confirmed (MOSHI_OPTIONS=1), ask one yes/no card per option, in order, and take the first approved one.
  if [ "${MOSHI_OPTIONS:-0}" = 1 ]; then
    local args=(); for o in "${opts[@]}"; do args+=(--option "$o"); done
    choice=$("${MOSHI:-moshi-hook}" ask --require-remote --timeout "$timeout" --source "$source" "${args[@]}" "$1"); rc=$?
  else
    choice="" rc=1; local n=${#opts[@]} i=0 r
    for o in "${opts[@]}"; do
      i=$((i + 1))
      "${MOSHI:-moshi-hook}" ask --require-remote --timeout "$timeout" --source "$source" "$1 — $i/$n: $o? (Approve=yes, Deny=next)"; r=$?
      if [ $r -eq 0 ]; then choice=$o; rc=0; break; fi
      if [ $r -ne 1 ]; then rc=$r; break; fi   # timeout or Moshi unreachable: stop asking
    done
  fi
}
log() {
  printf '{"at":"%s","source":"%s","question":%s,"choice":%s,"exit":%d}\n' "$(date -u +%FT%TZ)" "$source" \
    "$(printf %s "$1" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')" \
    "$(printf %s "$choice" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')" "$rc" >> "$dir/log/decisions.jsonl"
}

opts=("$@")
ask "$q"; log "$q"
if [ $rc -eq 0 ] && [ -n "$check" ] && [ "$choice" = "${opts[0]}" ] && ! bash -c "$check" >/dev/null 2>&1; then
  q2="Not done yet after \"$choice\": ${q:0:150}"
  ask "$q2"; log "$q2"
  if [ $rc -eq 0 ] && [ "$choice" = "${opts[0]}" ] && ! bash -c "$check" >/dev/null 2>&1; then rc=5; fi
fi
if [ $rc -eq 0 ] && [ -n "$grant" ] && [ "$choice" = "${opts[0]}" ]; then
  # The phone's yes reaches approve.mjs as a one-time token: 0600 in a fresh 0700 folder, naming exactly this act and fp.
  tdir=$(mktemp -d) && chmod 700 "$tdir" || exit 2
  nonce=$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')
  (umask 077; printf '{"act":"%s","fp":"%s","nonce":"%s"}' "$g_act" "$g_fp" "$nonce" > "$tdir/token")
  node "$root/tools/approve.mjs" grant "$g_policy" "$g_act" "$g_fp" --by "$by" --ttl "$ttl" --token "$tdir/token" \
    --log "${approvals:-$root/log/approvals.jsonl}" >&2 || rc=2
  rm -f "$tdir/token"; rmdir "$tdir" 2>/dev/null
fi
[ $rc -eq 0 ] && echo "$choice"
exit $rc
