#!/usr/bin/env bash
# Measures on Linux whether a node that got stuck after a long sleep comes back when only the node
# starts anew, behind the same proxy (helpers/tailnet/mobile_stuck_test.go). The library gets the 64
# packet buffers tailscale gives iOS, is stopped for longer than a WireGuard key lives, and then has
# to open many tunnels at once.
#
#   stuck-node.sh <work folder> [seconds asleep] [seconds watched]
#
# Prints one line for each case: with the limit and the safety net, with the limit alone, and
# without the limit. Fails when a case could not be measured.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$1"
work="$(cd "$1" && pwd)"
export STUCK_ASLEEP_SECONDS="${2:-200}" STUCK_WATCHED_SECONDS="${3:-90}"
cd "$here/../../../../helpers/tailnet"
go mod download tailscale.com
module="$(go list -m -f '{{.Dir}}' tailscale.com)"
"$here/patch-tailscale.sh" "$module" "$work/tailscale"
# The original limits of iOS, in the file Linux compiles.
{
  echo '//go:build !ios'
  echo
  cat "$module/wgengine/wgcfg/mem_ios.go"
} > "$work/tailscale/wgengine/wgcfg/mem_notios.go"
cp go.mod "$work/limited.mod"
cp go.sum "$work/limited.sum"
go mod edit -replace "tailscale.com=$work/tailscale" "$work/limited.mod"
tags=ts_omit_c2n,ts_omit_netlog,ts_omit_peerapiserver,lazurio_mobile,lazurio_trial
go test -c -tags "$tags" -o "$work/plain.test" .
go test -c -tags "$tags" -modfile "$work/limited.mod" -o "$work/limited.test" .

run() { # <library> <connections at once> <safety net: 1 or 0> <round>
  local log="$work/$1-$2-$3-$4.log"
  STUCK_LIBRARY="$work/$1.test" STUCK_BURST="$2" STUCK_NET="$3" \
    "$work/plain.test" -test.run '^TestReturnOfAStuckNode$' -test.timeout 15m > "$log" 2>&1 || true
  echo "$1 round=$4 $(grep '^RESULT' "$log" || echo "no result, see $log")"
}
for round in 1 2; do
  for burst in 20 40 80 120; do
    run limited "$burst" 1 "$round" &
    run limited "$burst" 0 "$round" &
  done
  run plain 120 0 "$round" &
done
wait
! grep -L '^RESULT' "$work"/*.log | grep .
