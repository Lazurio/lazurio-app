#!/usr/bin/env bash
# Runs the trial's cases on an iPhone simulator of a macOS runner; no Apple account.
# Usage: ci-ios.sh <name> <iOS version, as 26 or 18> <case>... (the cases are drive.py's)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="$here/out"
name="$1"
version="$2"
shift 2
mkdir -p "$out/build"
udid="$(xcrun simctl list devices available -j | python3 -c '
import json, re, sys
found = []
for runtime, items in json.load(sys.stdin)["devices"].items():
    match = re.search(r"SimRuntime\.iOS-(\d+)-(\d+)", runtime)
    if match and match.group(1) == sys.argv[1]:
        found += [((int(match.group(2)), d["name"]), d["udid"]) for d in items if d["name"].startswith("iPhone 1")]
print(max(found)[1])' "$version")"
xcrun simctl list devices | grep "$udid"
xcrun simctl boot "$udid" &
(cd "$repo/proofs/android-tailnet-webview/hostenv" && go build -o "$out/build/hostenv" .)
HOSTENV_DEBUG=1 nohup "$out/build/hostenv" -bind 127.0.0.1 -confirm-sign-in -api 127.0.0.1:18090 -out "$out/tailnet" \
  > "$out/hostenv.log" 2>&1 &
for _ in $(seq 1 90); do grep -aq 'ready:' "$out/hostenv.log" && break; sleep 1; done
grep -a 'ready:' "$out/hostenv.log"
"$here/build-ios-app.sh" "$out/tailnet" "$out/build"
xcrun simctl bootstatus "$udid" -b > /dev/null
xcrun simctl keychain "$udid" add-root-cert "$out/tailnet/ca.pem"
xcrun simctl install "$udid" "$out/build/LazurioTrial.app"
result=0
python3 "$here/drive.py" --platform ios --udid "$udid" --name "$name" --out "$out" "$@" || result=$?
xcrun simctl io "$udid" screenshot "$out/last.png" || true
exit "$result"
