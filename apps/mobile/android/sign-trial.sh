#!/usr/bin/env bash
# Signs the trial app that the workflow "Phone (Android)" built, with a key of this computer.
#
#   ./sign-trial.sh <folder of the unpacked artifact> [folder for the signed app]
#
# The first run makes the key outside the repository, in ~/.lazurio-app-trial (or the folder in
# LAZURIO_TRIAL_KEYS), readable only by you. Every later run uses it again: the phone takes a new
# build as an update, with the sign-in kept, only when the key is the same. Works on macOS and Linux.
set -euo pipefail
umask 077

fail() {
  echo "sign-trial: $*" >&2
  exit 1
}

[ $# -ge 1 ] && [ $# -le 2 ] || fail "usage: sign-trial.sh <folder of the artifact> [folder for the signed app]"
artifact="$1"
target="${2:-$1}"
unsigned="$artifact/lazurio-app-trial-unsigned.apk"
info="$artifact/trial-build.txt"
[ -f "$unsigned" ] || fail "there is no lazurio-app-trial-unsigned.apk in $artifact"
[ -f "$info" ] || fail "there is no trial-build.txt in $artifact"

# What this computer lacks, all at once.
missing=()
if command -v sha256sum > /dev/null; then
  sum() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum > /dev/null; then
  sum() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else
  missing+=("sha256sum or shasum")
fi
# macOS has a java and a keytool that only say that Java is not installed, so each has to run.
java="java"
keytool="keytool"
if [ -n "${JAVA_HOME:-}" ]; then
  java="$JAVA_HOME/bin/java"
  keytool="$JAVA_HOME/bin/keytool"
fi
if ! "$java" -version > /dev/null 2>&1 || ! "$keytool" -help > /dev/null 2>&1; then
  missing+=("a Java Development Kit 17 or newer (its bin in PATH, or JAVA_HOME)")
fi
tools=""
for sdk in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
  [ -n "$sdk" ] && [ -d "$sdk/build-tools" ] || continue
  # The newest of the installed ones that is no preview.
  for candidate in $(ls "$sdk/build-tools" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -t . -k 1,1n -k 2,2n -k 3,3n); do
    [ -x "$sdk/build-tools/$candidate/apksigner" ] && tools="$sdk/build-tools/$candidate"
  done
  [ -z "$tools" ] || break
done
[ -n "$tools" ] || missing+=("the Android SDK's build-tools (set ANDROID_HOME, or run: sdkmanager \"build-tools;36.0.0\")")
if [ ${#missing[@]} -gt 0 ]; then
  echo "sign-trial: this computer lacks:" >&2
  printf '  - %s\n' "${missing[@]}" >&2
  exit 1
fi
[ -z "${JAVA_HOME:-}" ] || export JAVA_HOME

value() { sed -n "s/^$1=//p" "$info"; }
expected="$(value sha256)"
run="$(value run)"
[[ "$expected" =~ ^[0-9a-f]{64}$ ]] || fail "trial-build.txt names no SHA-256"
[[ "$run" =~ ^[0-9]+$ ]] || fail "trial-build.txt names no run"
actual="$(sum "$unsigned")"
[ "$actual" = "$expected" ] || fail "the app is not the one the workflow built: its SHA-256 is $actual, not $expected"

keys="${LAZURIO_TRIAL_KEYS:-$HOME/.lazurio-app-trial}"
store="$keys/trial.p12"
password="$keys/trial.password"
if [ ! -e "$store" ] && [ ! -e "$password" ]; then
  mkdir -p "$keys"
  chmod 700 "$keys"
  od -An -N 24 -tx1 /dev/urandom | tr -d ' \n' > "$password.new"
  "$keytool" -genkeypair -alias trial -keyalg EC -groupname secp256r1 -validity 3650 \
    -dname "CN=Lazurio App trial" -storetype PKCS12 -keystore "$store.new" \
    -storepass:file "$password.new" > /dev/null 2>&1 || fail "keytool could not make the key in $keys"
  mv "$password.new" "$password"
  mv "$store.new" "$store"
  echo "Made this computer's key in $keys. Keep it: without it the next build is no update."
fi
[ -f "$store" ] && [ -f "$password" ] || fail "only a part of the key is in $keys; put the other part back"
chmod 600 "$store" "$password"

mkdir -p "$target"
signed="$target/lazurio-app-trial-$run.apk"
"$tools/apksigner" sign --ks "$store" --ks-key-alias trial --ks-pass "file:$password" \
  --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false \
  --out "$signed.new" "$unsigned"
"$tools/apksigner" verify --min-sdk-version 30 "$signed.new"
mv "$signed.new" "$signed"
chmod 644 "$signed"

echo "commit:          $(value commit)"
echo "run:             $run"
echo "unsigned SHA-256: $actual"
echo "signed SHA-256:   $(sum "$signed")"
echo "signed app:       $signed"
