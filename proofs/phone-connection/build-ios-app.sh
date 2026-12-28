#!/usr/bin/env bash
# Builds the trial's iOS app for the simulator with the newest Xcode chosen by DEVELOPER_DIR:
# helpers/tailnet as a C archive with the first proof's export and the trial's additions, linked
# into TrialApp.swift and signed ad hoc. Usage: build-ios-app.sh <hostenv out> <build folder>
# BUFFERS=<count> builds the node with that many packet buffers instead of the library's 64 on iOS.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
hostenv_out="$1"
build="$2"
helper="$repo/helpers/tailnet"
app="$build/LazurioTrial.app"
mkdir -p "$app"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
flags="-isysroot $sdk -target arm64-apple-ios17.0-simulator"
# The first proof's export, with a log of everything the node says.
sed 's|slog.New(slog.NewJSONHandler(os.Stderr, nil))|proofLogger(request.StateDirectory)|; /^[[:space:]]*"os"$/d; /^[[:space:]]*"log\/slog"$/d' \
  "$repo/proofs/ios-tailnet-webview/helper-overlay/ios_export.go" > "$build/ios_export.go"
grep -q proofLogger "$build/ios_export.go"
cat > "$build/overlay.json" <<JSON
{"Replace":{
  "$helper/ios_export.go":"$build/ios_export.go",
  "$helper/proof_control.go":"$here/helper-overlay/proof_control.go",
  "$helper/ios_connection.go":"$here/helper-overlay/ios_connection.go"
}}
JSON
modfile=()
if [ -n "${BUFFERS:-}" ]; then
  # An overlay cannot replace a file of the module cache, so the library is copied.
  cp -R "$(cd "$helper" && go mod download tailscale.com && go list -m -f '{{.Dir}}' tailscale.com)" "$build/tailscale"
  chmod -R u+w "$build/tailscale"
  limit="$build/tailscale/wgengine/wgcfg/mem_ios.go"
  # The copy is made for one original. When a new version of the library changes the file, the build
  # stops here, so nobody carries the change over a file nobody has read.
  echo "27d33b063c12a316fed090ce77b9f445f8444c27a802461daa362fcb16e07c4f  $limit" | shasum -a 256 -c --status || {
    echo "mem_ios.go of tailscale.com has changed: read the change, then renew the patch and this checksum" >&2
    exit 1
  }
  sed "s/WithPreallocatedBuffersPerPool(64)/WithPreallocatedBuffersPerPool($BUFFERS)/" "$limit" > "$limit.new"
  mv "$limit.new" "$limit"
  grep "WithPreallocatedBuffersPerPool($BUFFERS)" "$limit"
  cp "$helper/go.sum" "$build/helper.sum"
  cp "$helper/go.mod" "$build/helper.mod"
  echo "replace tailscale.com => $build/tailscale" >> "$build/helper.mod"
  modfile=(-modfile "$build/helper.mod")
fi
(cd "$helper" && GOOS=ios GOARCH=arm64 CGO_ENABLED=1 CC="$(xcrun --sdk iphonesimulator -f clang)" \
  CGO_CFLAGS="$flags" CGO_LDFLAGS="$flags" go build ${modfile[@]+"${modfile[@]}"} -buildmode=c-archive -overlay "$build/overlay.json" -trimpath \
  -tags ts_omit_c2n,ts_omit_netlog,ts_omit_peerapiserver -o "$build/libtailnet.a" .)
sed 's/LazurioProof</LazurioTrial</; s/io.lazurio.app.proof/io.lazurio.app.trial/' \
  "$repo/proofs/ios-tailnet-webview/App/Info.plist" > "$app/Info.plist"
cp "$hostenv_out/tailnet.json" "$app/tailnet.json"
xcrun --sdk iphonesimulator swiftc -parse-as-library -swift-version 5 -target arm64-apple-ios17.0-simulator \
  -import-objc-header "$build/libtailnet.h" "$here/ios/TrialApp.swift" -L "$build" -ltailnet -lresolv \
  -framework Security -framework CoreFoundation -framework Foundation -framework SystemConfiguration \
  -framework Network -framework WebKit -framework UIKit -framework CryptoKit -o "$app/LazurioTrial"
codesign --force --sign - "$app"
