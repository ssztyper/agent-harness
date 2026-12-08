#!/usr/bin/env bash
# Put one secret into a vars.json from the phone (Moshi terminal) or any terminal, without it showing on screen, in
# chat or in a log: the value is read hidden from the keyboard (paste it), and only its length is printed.
# usage: workers/phone/set-var.sh <path to vars.json> <NAME>   e.g. workers/phone/set-var.sh app/vars.json API_KEY
set -euo pipefail
file=${1:?path to vars.json} name=${2:?variable name}
[[ $name =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "name must be UPPER_CASE"; exit 2; }
read -rsp "Paste $name (hidden), then Enter: " value; echo
[ -n "$value" ] || { echo "nothing pasted; $file unchanged"; exit 1; }
umask 077  # nothing this script creates is ever readable by others
VALUE=$value python3 -I - "$file" "$name" <<'PY'
import json, os, sys
path, name = sys.argv[1], sys.argv[2]
try:
    with open(path) as f:
        data = json.load(f)
except FileNotFoundError:
    data = {}
data[name] = os.environ["VALUE"].strip()
# A new file created 0600 beside the old one, then renamed over it: the value never lands in an existing file whose
# mode (or a hard link to it) may let others read it, and a crash leaves the old file whole.
tmp = f"{path}.tmp-{os.getpid()}"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
try:
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, path)
except BaseException:
    os.unlink(tmp)
    raise
print(f"{name} set in {path}, length {len(data[name])}")
PY
