#!/usr/bin/env bash
# Builds helpers/tailnet for the trial's emulator as a static Linux binary, which Android's kernel
# runs, with what Android needs (../android-tailnet-webview/helper-overlay) and the trial's control
# socket. helpers/tailnet itself is not touched; the changed main.go is a copy made here. Copies the
# test tailnet's CA and entry that hostenv wrote. TARGETS adds arm64:arm64-v8a.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
app="$repo/proofs/android-tailnet-webview"
hostenv_out="$1"
helper="$repo/helpers/tailnet"
work="$(mktemp -d)"
sed 's|^\terr = serve(|\tserveProofControl(proxy, nodes, logger)\n&|' "$helper/main.go" > "$work/main.go"
grep -q serveProofControl "$work/main.go"
cat > "$work/overlay.json" <<JSON
{"Replace":{
  "$helper/main.go":"$work/main.go",
  "$helper/androidbin_proof.go":"$app/helper-overlay/androidbin_proof.go",
  "$helper/proof_control.go":"$here/helper-overlay/proof_control.go",
  "$helper/proof_socket.go":"$here/helper-overlay/proof_socket.go"
}}
JSON
for target in ${TARGETS:-amd64:x86_64}; do
  mkdir -p "$app/app/src/main/jniLibs/${target#*:}"
  (cd "$helper" && GOOS=linux GOARCH="${target%:*}" CGO_ENABLED=0 go build -overlay "$work/overlay.json" -trimpath \
    -tags ts_omit_c2n,ts_omit_netlog,ts_omit_peerapiserver -ldflags "-s -w -X main.version=0.0.2-android-trial" \
    -o "$app/app/src/main/jniLibs/${target#*:}/liblazurio_tailnet.so" .)
done
mkdir -p "$app/app/src/main/res/raw" "$app/app/src/main/assets/tailnets"
cp "$hostenv_out/ca.pem" "$app/app/src/main/res/raw/proof_ca.pem"
cp "$hostenv_out/tailnet.json" "$app/app/src/main/assets/tailnets/proof.json"
