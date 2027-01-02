#!/usr/bin/env bash
# Builds helpers/tailnet as a static library for the app. Xcode runs it before it compiles the app
# (the phase "Tailnet library") and says through its environment for which system and where:
# PLATFORM_NAME, SDKROOT, IPHONEOS_DEPLOYMENT_TARGET, LAZURIO_VERSION and LAZURIO_LIBRARY_DIR.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
helper="$(cd "$here/../../../../helpers/tailnet" && pwd)"
# An Xcode started from the Dock does not know where Go is.
export PATH="$PATH:/usr/local/go/bin:/opt/homebrew/bin"
command -v go > /dev/null || { echo "error: the tailnet library needs Go" >&2; exit 1; }
out="$LAZURIO_LIBRARY_DIR"
mkdir -p "$out"
case "$PLATFORM_NAME" in
  iphoneos) target="arm64-apple-ios$IPHONEOS_DEPLOYMENT_TARGET" ;;
  iphonesimulator) target="arm64-apple-ios$IPHONEOS_DEPLOYMENT_TARGET-simulator" ;;
  *) echo "error: no library for $PLATFORM_NAME" >&2; exit 1 ;;
esac

cd "$helper"
# Go builds for the Mac what runs on the Mac, so Xcode's settings for the phone must not reach it.
sdk="$SDKROOT"
unset SDKROOT
go mod download tailscale.com
cp go.mod "$out/helper.mod"
cp go.sum "$out/helper.sum"
# Only the measurement of a node that gets stuck asks for the original limit (phone-ios.yml).
if [ "${LAZURIO_ORIGINAL_BUFFERS:-NO}" != YES ]; then
  "$here/patch-tailscale.sh" "$(go list -m -f '{{.Dir}}' tailscale.com)" "$out/tailscale"
  go mod edit -replace "tailscale.com=$out/tailscale" "$out/helper.mod"
fi

flags="-isysroot $sdk -target $target"
GOOS=ios GOARCH=arm64 CGO_ENABLED=1 CC="$(xcrun --sdk "$PLATFORM_NAME" -f clang)" \
  CGO_CFLAGS="$flags" CGO_LDFLAGS="$flags" \
  go build -modfile "$out/helper.mod" -buildmode=c-archive -trimpath -buildvcs=false \
  -tags ts_omit_c2n,ts_omit_netlog,ts_omit_peerapiserver,lazurio_mobile,lazurio_trial \
  -ldflags "-s -w -X main.version=$LAZURIO_VERSION" -o "$out/liblazurio_tailnet.a" .
