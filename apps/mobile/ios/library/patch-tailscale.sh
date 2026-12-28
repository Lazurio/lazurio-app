#!/usr/bin/env bash
# Copies tailscale's module and replaces one file in the copy, mem_ios.go beside this script, which
# says why. Fails when the original is not the file the replacement was made from: then somebody has
# to read what changed, change mem_ios.go to match and write the new checksum here.
#
#   patch-tailscale.sh <tailscale's module> <folder for the copy>
set -euo pipefail
original=27d33b063c12a316fed090ce77b9f445f8444c27a802461daa362fcb16e07c4f
file=wgengine/wgcfg/mem_ios.go
here="$(cd "$(dirname "$0")" && pwd)"
module="$1"
copy="$2"
found="$(shasum -a 256 "$module/$file" 2>/dev/null | cut -d ' ' -f 1 || true)"
if [ "$found" != "$original" ]; then
  echo "error: $file of this tailscale is not the one apps/mobile/ios/library/mem_ios.go replaces (sha256 ${found:-none}). Read what changed and follow patch-tailscale.sh." >&2
  exit 1
fi
rm -rf "$copy"
mkdir -p "$copy"
cp -R "$module/." "$copy"
chmod -R u+w "$copy"
cp "$here/mem_ios.go" "$copy/$file"
