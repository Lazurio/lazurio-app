#!/usr/bin/env bash
# Starts a virtual phone on a GitHub runner, with the Android SDK that is already there, installs
# what the tests need and runs them. Only for the workflow: a runner is thrown away afterwards.
#
#   emulator.sh <the emulator's build of the app> <folder for logs> <arguments of go test>...
set -euo pipefail
app="$(realpath "$1")"
mkdir -p "$2"
out="$(realpath "$2")"
shift 2
cd "$(dirname "$0")"
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "only for GitHub Actions" >&2; exit 1; }
sdk="$ANDROID_HOME"
export PATH="$sdk/platform-tools:$PATH"
# avdmanager and the emulator look for a virtual phone in different folders unless told one.
export ANDROID_AVD_HOME="$HOME/.android/avd"
mkdir -p "$ANDROID_AVD_HOME"
tools="$sdk/cmdline-tools/latest/bin"
image="system-images;android-36;google_apis;x86_64"
bridge=172.17.0.1

tests_built() {
  go test -c -o "$out/phone.test" .
  # The test network has the ports of the web and of names.
  sudo setcap cap_net_bind_service=+ep "$out/phone.test"
}

echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm.rules > /dev/null
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=kvm
tests_built &
building=$!
(yes || true) | "$tools/sdkmanager" --licenses > /dev/null || true
"$tools/sdkmanager" --install emulator platform-tools "$image" > /dev/null
echo no | "$tools/avdmanager" create avd --force --name trial --package "$image" --device pixel_6 > /dev/null
# The phone keeps its keyboard on the screen, as a real one does.
sed -i 's/^hw.keyboard *=.*/hw.keyboard=no/' "$ANDROID_AVD_HOME/trial.avd/config.ini"
nohup "$sdk/emulator/emulator" -avd trial -no-window -gpu swiftshader_indirect -no-audio -no-boot-anim \
  -no-snapshot -no-metrics -memory 4096 -cores 3 -dns-server "$bridge" > "$out/emulator.log" 2>&1 &
timeout 300 adb wait-for-device
timeout 300 adb shell 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 1; done'
wait "$building"

adb shell 'svc power stayon true
  settings put global hide_error_dialogs 1
  settings put global window_animation_scale 0
  settings put global transition_animation_scale 0
  settings put global animator_duration_scale 0
  settings put system screen_off_timeout 1800000
  settings put secure show_ime_with_hard_keyboard 1
  settings put global captive_portal_mode 0
  svc data enable
  wm dismiss-keyguard'
# The browser starts without its welcome, and the network without looking for the real internet.
adb shell 'echo "chrome --disable-fre --no-first-run --no-default-browser-check" > /data/local/tmp/chrome-command-line
  am set-debug-app --persistent com.android.chrome
  svc wifi disable; sleep 2; svc wifi enable'
adb logcat -G 16M
adb logcat -c

result=0
"$out/phone.test" -test.v -test.timeout 25m -app "$app" -bind "$bridge" -out "$out" "$@" || result=$?
rm -f "$out/phone.test"
if [ "$result" != 0 ]; then
  adb exec-out screencap -p > "$out/last.png" || true
  adb logcat -d > "$out/logcat.txt" || true
  adb shell run-as io.lazurio.app.trial cat cache/tailnet.log > "$out/tailnet.log" || true
fi
exit "$result"
