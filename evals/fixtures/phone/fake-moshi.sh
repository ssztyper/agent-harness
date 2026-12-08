#!/bin/sh
# A stand-in for moshi-hook in evals: appends every call's arguments to $MOSHI_LOG and answers "job start" with an id.
printf '%s\n' "$*" >> "${MOSHI_LOG:?}"
[ "$1 $2" = "job start" ] && echo job-1
exit 0
