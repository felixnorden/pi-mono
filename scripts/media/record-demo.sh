#!/usr/bin/env bash
# Record a pi pane while a question is answered, to HTML frames.
#
# The pane must already show an open `question` prompt (see README). The
# function keys below move to the second option, back to the first, and submit.
# Rex capture takes ~0.1s per frame, so the loop lands near 8 fps.
set -euo pipefail

session=${1:?usage: record-demo.sh SESSION BLOCK OUTDIR}
block=${2:?usage: record-demo.sh SESSION BLOCK OUTDIR}
out=${3:?usage: record-demo.sh SESSION BLOCK OUTDIR}
count=${4:-90}

mkdir -p "$out"
rm -f "$out"/f*.html

record() {
  for i in $(seq 1 "$count"); do
    if ! rex capture -s "$session" -b "$block" --format=html --trim >"$out/f$(printf '%03d' "$i").html"; then
      break
    fi
    sleep 0.06
  done
}

record &
recorder=$!

sleep 1.0
rex send-key -s "$session" -b "$block" down
sleep 0.55
rex send-key -s "$session" -b "$block" down
sleep 0.55
rex send-key -s "$session" -b "$block" up
sleep 0.55
rex send-key -s "$session" -b "$block" enter

wait "$recorder"
echo "frames: $(find "$out" -name 'f*.html' | wc -l | tr -d ' ')"
