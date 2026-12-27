#!/usr/bin/env bash
# Runs the trial's cases on an Android emulator of a GitHub runner, with the Android SDK that is
# already there. Usage: ci-android.sh <name> <case>... (the cases are drive.py's)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
app="$repo/proofs/android-tailnet-webview"
out="$here/out"
name="$1"
shift
mkdir -p "$out/build"
sdk="$ANDROID_HOME"
export PATH="$sdk/platform-tools:$PATH"
# avdmanager and the emulator look for a virtual phone in different folders unless told one.
export ANDROID_AVD_HOME="$HOME/.android/avd"
mkdir -p "$ANDROID_AVD_HOME"
tools="$sdk/cmdline-tools/latest/bin"
image="system-images;android-36;google_apis;x86_64"
gradle_version=8.14.3
gradle_sha256=bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531

emulator_up() {
  echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm.rules
  sudo udevadm control --reload-rules
  sudo udevadm trigger --name-match=kvm
  (yes || true) | "$tools/sdkmanager" --licenses > /dev/null || true
  "$tools/sdkmanager" --install emulator platform-tools "$image" > /dev/null
  echo no | "$tools/avdmanager" create avd --force --name trial --package "$image" --device pixel_6
  nohup "$sdk/emulator/emulator" -avd trial -no-window -gpu swiftshader_indirect -no-audio -no-boot-anim \
    -no-snapshot -no-metrics -memory 4096 -cores 3 > "$out/emulator.log" 2>&1 &
  timeout 300 adb wait-for-device
  timeout 300 adb shell 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 1; done'
}

app_built() {
  (cd "$app/hostenv" && go build -o "$out/build/hostenv" .)
  nohup "$out/build/hostenv" -confirm-sign-in -api 127.0.0.1:18090 -out "$out/tailnet" > "$out/hostenv.log" 2>&1 &
  for _ in $(seq 1 90); do grep -aq 'ready:' "$out/hostenv.log" && break; sleep 1; done
  grep -a 'ready:' "$out/hostenv.log"
  "$here/build-android-helper.sh" "$out/tailnet"
  curl -fsSL --retry 3 -o "$out/build/gradle.zip" "https://services.gradle.org/distributions/gradle-$gradle_version-bin.zip"
  echo "$gradle_sha256  $out/build/gradle.zip" | sha256sum -c
  unzip -q "$out/build/gradle.zip" -d "$out/build"
  (cd "$app" && JAVA_HOME="${JAVA_HOME_21_X64:-$JAVA_HOME}" "$out/build/gradle-$gradle_version/bin/gradle" \
    --no-daemon --quiet assembleDebug)
}

emulator_up > "$out/emulator-up.log" 2>&1 &
emulator=$!
app_built
wait "$emulator" || { cat "$out/emulator-up.log"; tail -50 "$out/emulator.log"; exit 1; }
adb install "$app/app/build/outputs/apk/debug/app-debug.apk"
# The screen stays on, unless a case turns it off, and nothing covers the app.
adb shell svc power stayon true
adb shell settings put global hide_error_dialogs 1
adb shell settings put system screen_off_timeout 1800000
adb shell wm dismiss-keyguard
adb shell svc data enable
adb logcat -G 16M
result=0
python3 "$here/drive.py" --platform android --name "$name" --out "$out" "$@" || result=$?
adb exec-out screencap -p > "$out/last.png" || true
adb logcat -d > "$out/logcat.txt" || true
exit "$result"
