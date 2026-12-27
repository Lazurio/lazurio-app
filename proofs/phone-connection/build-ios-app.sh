#!/usr/bin/env bash
# Builds the trial's iOS app for the simulator with the newest Xcode chosen by DEVELOPER_DIR:
# helpers/tailnet as a C archive with the first proof's export and the trial's additions, linked
# into TrialApp.swift and signed ad hoc. Usage: build-ios-app.sh <hostenv out> <build folder>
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
(cd "$helper" && GOOS=ios GOARCH=arm64 CGO_ENABLED=1 CC="$(xcrun --sdk iphonesimulator -f clang)" \
  CGO_CFLAGS="$flags" CGO_LDFLAGS="$flags" go build -buildmode=c-archive -overlay "$build/overlay.json" -trimpath \
  -tags ts_omit_c2n,ts_omit_netlog,ts_omit_peerapiserver -o "$build/libtailnet.a" .)
sed 's/LazurioProof</LazurioTrial</; s/io.lazurio.app.proof/io.lazurio.app.trial/' \
  "$repo/proofs/ios-tailnet-webview/App/Info.plist" > "$app/Info.plist"
cp "$hostenv_out/tailnet.json" "$app/tailnet.json"
xcrun --sdk iphonesimulator swiftc -parse-as-library -swift-version 5 -target arm64-apple-ios17.0-simulator \
  -import-objc-header "$build/libtailnet.h" "$here/ios/TrialApp.swift" -L "$build" -ltailnet -lresolv \
  -framework Security -framework CoreFoundation -framework Foundation -framework SystemConfiguration \
  -framework Network -framework WebKit -framework UIKit -framework CryptoKit -o "$app/LazurioTrial"
codesign --force --sign - "$app"
