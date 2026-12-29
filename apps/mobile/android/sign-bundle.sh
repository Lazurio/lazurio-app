#!/usr/bin/env bash
# Signs the trial's bundle for Google Play with the upload key of this computer. Google signs what
# people install with a key of its own, so an app signed by sign-trial.sh is not updated by it.
#
#   ./sign-bundle.sh <folder of the unpacked artifact> <folder for the signed bundle>
#
# It needs a JDK, and upload.p12 with upload.password in ~/.lazurio-app-trial (or LAZURIO_TRIAL_KEYS).
set -euo pipefail
umask 077

fail() {
  echo "sign-bundle: $*" >&2
  exit 1
}

[ $# -eq 2 ] || fail "usage: sign-bundle.sh <folder of the artifact> <folder for the signed bundle>"
unsigned="$1/lazurio-app-trial-unsigned.aab"
run="$(sed -n 's/^run=//p' "$1/trial-build.txt")"
expected="$(sed -n 's/^bundle_sha256=//p' "$1/trial-build.txt")"
[[ "$run" =~ ^[0-9]+$ && "$expected" =~ ^[0-9a-f]{64}$ ]] || fail "trial-build.txt names no run or no bundle"
actual="$(openssl dgst -sha256 -r "$unsigned" | cut -d ' ' -f 1)"
[ "$actual" = "$expected" ] || fail "the bundle is not the one the workflow built"

keys="${LAZURIO_TRIAL_KEYS:-$HOME/.lazurio-app-trial}"
mkdir -p "$2"
signed="$2/lazurio-app-trial-$run.aab"
jarsigner -keystore "$keys/upload.p12" -storepass:file "$keys/upload.password" \
  -sigalg SHA256withRSA -digestalg SHA-256 -signedjar "$signed.new" "$unsigned" upload > /dev/null
[[ "$(jarsigner -verify "$signed.new")" == *"jar verified"* ]] || fail "the signature does not verify"
mv "$signed.new" "$signed"
echo "signed bundle: $signed"
