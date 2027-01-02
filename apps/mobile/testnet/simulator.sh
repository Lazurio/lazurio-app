#!/usr/bin/env bash
# Starts a simulator on a GitHub runner, installs the app and runs the tests with ios/Driver at its
# side. Only for the workflow: it writes names into the runner's /etc/hosts, and a runner is thrown
# away afterwards.
#
#   simulator.sh <folder of build-for-testing's products> <device> <iOS version> <folder for logs> <arguments of go test>...
set -euo pipefail
products="$(cd "$1" && pwd)"
device="$2"
system="$3"
mkdir -p "$4"
out="$(cd "$4" && pwd)"
shift 4
cd "$(dirname "$0")"
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "only for GitHub Actions" >&2; exit 1; }

# The Mac has no power for two of them.
xcrun simctl shutdown all
udid="$(xcrun simctl create trial "$device" "com.apple.CoreSimulator.SimRuntime.iOS-${system//./-}")"
xcrun simctl boot "$udid" &
# The names of the test world that are not in its tailnet. The simulator asks the Mac for names.
echo "127.0.0.1 headscale.exampleorganization.lazurio.io dashboard.lazurio.ai auth.lazurio.ai github.com accounts.google.com appleid.apple.com attacker.example phone.attacker.example service.example" |
  sudo tee -a /etc/hosts > /dev/null
go test -c -o "$out/phone.test" .
xcrun simctl bootstatus "$udid" -b > /dev/null
# A new simulator goes on with its own work for minutes after its start, and nothing it is asked for
# meanwhile comes in time.
# The Mac's own search looks at every file of the simulator meanwhile.
sudo mdutil -a -i off > /dev/null 2>&1 || true
# The service for push notifications tries to connect over and over there, and whoever keeps the log has
# more to write than the Mac can. No test needs it.
xcrun simctl spawn "$udid" launchctl bootout system/com.apple.apsd 2>&1 | head -n 2 || true
sudo launchctl bootout system/com.apple.apsd 2>&1 | head -n 2 || true
for _ in $(seq 60); do
  load="$(sysctl -n vm.loadavg | awk '{ print int($2) }')"
  [ "$load" -lt 6 ] && break
  sleep 10
done
echo "the Mac's load is $load after $SECONDS s, with $(sysctl -n hw.ncpu) processors. What works the most:"
ps -Aro %cpu,comm | sed 's|/.*/||' | head -n 12 || true
# A person's keyboard is on the screen.
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
xcrun simctl install "$udid" "$products"/Debug-iphonesimulator/LazurioApp.app

xcodebuild test-without-building -xctestrun "$(echo "$products"/*.xctestrun)" \
  -destination "platform=iOS Simulator,id=$udid" -only-testing:Driver \
  -resultBundlePath "$out/driver.xcresult" > "$out/driver.log" 2>&1 &
driver=$!
result=0
"$out/phone.test" -test.v -test.timeout 150m -udid "$udid" -out "$out" "$@" || result=$?
rm -f "$out/phone.test"
if [ "$result" != 0 ]; then
  xcrun simctl io "$udid" screenshot "$out/last.png" || true
  xcrun simctl spawn "$udid" log show --last 15m --style compact \
    --predicate 'process == "LazurioApp" OR process == "Driver-Runner"' > "$out/system.log" || true
  cp -R "$(xcrun simctl get_app_container "$udid" io.lazurio.app.trial data)/Library/Application Support/private/trial" "$out/record" || true
  cp -R "$HOME/Library/Logs/DiagnosticReports" "$out/crashes" || true
fi
# The driver ends when the tests close its connection.
wait "$driver" || true
xcrun simctl delete "$udid" || true
exit "$result"
