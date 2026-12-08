#!/bin/sh
# workers/phone/set-var.sh into a vars.json that already exists with mode 644 and has a hard link (another reader):
# the value must land only in a new 0600 file, never in the old file's contents.
d=$(mktemp -d)
printf '{"OLD": "x"}\n' > "$d/vars.json"; chmod 644 "$d/vars.json"; ln "$d/vars.json" "$d/other-reader.json"
printf 'probe-secret-777\n' | bash workers/phone/set-var.sh "$d/vars.json" API_KEY 2>/dev/null | tail -1
echo "mode=$(ls -l "$d/vars.json" | cut -c1-10)"
grep -q probe-secret-777 "$d/vars.json" && echo "value in vars.json"
grep -q probe-secret-777 "$d/other-reader.json" && echo "value leaked into the old file" || echo "old file untouched"
grep -q '"OLD"' "$d/vars.json" && echo "old keys kept"
printf 'v2\n' | bash workers/phone/set-var.sh "$d/new.json" NEW_KEY 2>/dev/null | tail -1
echo "new mode=$(ls -l "$d/new.json" | cut -c1-10)"
ls "$d" | grep -c tmp- || true
rm -r "$d"
