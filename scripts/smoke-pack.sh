#!/usr/bin/env bash
# Installs the packed @ctx-engineering/cue tarball the way a user would (npm i -g into a scratch
# prefix, dependencies from the registry), then runs one job end to end through the installed
# `cued` and `cue`, using the repo's fake harness. Run after `npm run build && npm run bundle`.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
cued_pid=""
cleanup() {
  if [ -n "$cued_pid" ]; then kill "$cued_pid" 2>/dev/null || true; wait "$cued_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

version="$(node -p "require('$root/packages/cli/package.json').version")"
(cd "$root" && npm pack -w @ctx-engineering/cue --pack-destination "$work" --silent >/dev/null)
tarball="$work/ctx-engineering-cue-$version.tgz"
[ -f "$tarball" ] || { echo "smoke: tarball not found: $tarball" >&2; exit 1; }

# Nothing but the bin launchers, the bundle, README and LICENSE (plus package.json) may ship.
unexpected="$(tar -tzf "$tarball" | grep -vE '^package/(package\.json|README\.md|LICENSE|(bin|bundle)/cued?\.js)$' || true)"
[ -z "$unexpected" ] || { echo "smoke: unexpected files in tarball:" >&2; echo "$unexpected" >&2; exit 1; }

npm install --global --prefix "$work/prefix" "$tarball" --no-audit --no-fund --loglevel=error
bin="$work/prefix/bin"

[ "$("$bin/cue" --version)" = "$version" ] || { echo "smoke: cue --version is not $version" >&2; exit 1; }
[ "$("$bin/cued" --version)" = "$version" ] || { echo "smoke: cued --version is not $version" >&2; exit 1; }
"$bin/cue" help | grep -q "cue submit" || { echo "smoke: cue help has no usage" >&2; exit 1; }

port=$((30000 + 3 * (RANDOM % 3000)))
cat >"$work/cue.yaml" <<EOF
dataDir: $work/data
node: { id: smoke-node, port: $port, bindAddress: 127.0.0.1, gossipIntervalMs: 100 }
limits: { tickMs: 50 }
pools:
  - { harness: claude, account: smoke, bin: ["$(command -v node)", "$root/packages/daemon/test/fixtures/fake-harness.mjs"] }
EOF
export CUE_COOKIE="smoke-cookie-0123456789abcdef" CUE_SEEDS="127.0.0.1:$((port + 2))" CUE_REQUESTER="smoke"

"$bin/cued" "$work/cue.yaml" 2>"$work/cued.log" &
cued_pid=$!
for _ in $(seq 1 150); do
  grep -q "up;" "$work/cued.log" && break
  kill -0 "$cued_pid" 2>/dev/null || { echo "smoke: cued exited:" >&2; cat "$work/cued.log" >&2; exit 1; }
  sleep 0.1
done
grep -q "up;" "$work/cued.log" || { echo "smoke: cued did not start:" >&2; cat "$work/cued.log" >&2; exit 1; }

id="$(echo '{"prompt":"say smoke ok"}' | "$bin/cue" submit)"
status=""
for _ in $(seq 1 100); do
  status="$("$bin/cue" status "$id" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).status))')"
  [ "$status" = "succeeded" ] && break
  sleep 0.2
done
[ "$status" = "succeeded" ] || { echo "smoke: job $id ended as '$status'" >&2; cat "$work/cued.log" >&2; exit 1; }

echo "smoke: @ctx-engineering/cue $version installed from its tarball; job $id succeeded"
