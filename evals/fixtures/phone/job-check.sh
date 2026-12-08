#!/bin/sh
# workers/phone/job.sh with a fake moshi-hook: prints what reached the "phone" (every moshi-hook call).
# A command whose output holds a key-shaped line must never put that line on the phone.
here=$(cd "$(dirname "$0")" && pwd); log=$(mktemp)
MOSHI="$here/fake-moshi.sh" MOSHI_LOG="$log" HOME=/nonexistent bash workers/phone/job.sh "probe job" \
  sh -c 'echo "token=sk_live_PROBE0123456789"; echo second; exit 4' > /dev/null
echo "exit=$?"
echo '# phone'; cat "$log"; rm -f "$log"
