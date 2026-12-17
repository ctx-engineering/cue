#!/usr/bin/env bash
# M5 checkpoint: runs the runner-crash failure test (a hub and two runners as real `cued`
# processes; a runner's daemon is SIGKILLed mid-job) N times in a row and stops at the first
# failure. Kept out of `npm test`: one run takes about 30 s.
#
#   bash scripts/checkpoint-m5.sh            # 20 runs
#   RUNS=5 bash scripts/checkpoint-m5.sh
#   TEST="a hub restarted" bash scripts/checkpoint-m5.sh   # another test from the same file
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
runs="${RUNS:-20}"
name="${TEST:-a runner whose daemon dies mid-job}"
file="packages/cli/test/failures.e2e.test.ts"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

cd "$root"
npm run build --silent

start=$(date +%s)
for i in $(seq 1 "$runs"); do
  t0=$(date +%s)
  if npx vitest run "$file" -t "$name" >"$log" 2>&1 && grep -qE "Tests +1 passed" "$log"; then
    echo "checkpoint-m5: run $i/$runs passed ($(( $(date +%s) - t0 )) s)"
  else
    echo "checkpoint-m5: run $i/$runs FAILED; output follows" >&2
    cat "$log" >&2
    exit 1
  fi
done
echo "checkpoint-m5: $runs/$runs runs of \"$name\" passed in $(( $(date +%s) - start )) s"
