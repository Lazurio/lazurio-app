#!/usr/bin/env bash
# Checks patch-tailscale.sh against the tailscale version the helper uses: it replaces exactly one
# file of it, and refuses when that file changed or is gone.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'chmod -R u+w "$work"; rm -rf "$work"' EXIT
cd "$here/../../../../helpers/tailnet"
go mod download tailscale.com
module="$(go list -m -f '{{.Dir}}' tailscale.com)"

"$here/patch-tailscale.sh" "$module" "$work/copy"
changed="$(diff -rq "$module" "$work/copy" || true)"
[ "$(wc -l <<< "$changed")" -eq 1 ] && grep -q 'wgengine/wgcfg/mem_ios.go' <<< "$changed" ||
  { echo "not exactly one file changed: $changed" >&2; exit 1; }
# One line of code differs, whatever the comments say.
code() { "$(go env GOROOT)/bin/gofmt" "$1" | grep -v '^[[:space:]]*//' | sed '/^$/d'; }
difference="$(diff <(code "$module/wgengine/wgcfg/mem_ios.go") <(code "$here/mem_ios.go") || true)"
[ "$(grep -c '^[<>]' <<< "$difference")" -eq 2 ] ||
  { echo "more than the limit differs: $difference" >&2; exit 1; }

mkdir -p "$work/newer/wgengine/wgcfg"
cp "$module/wgengine/wgcfg/mem_ios.go" "$work/newer/wgengine/wgcfg/"
chmod u+w "$work/newer/wgengine/wgcfg/mem_ios.go"
echo '// A later version.' >> "$work/newer/wgengine/wgcfg/mem_ios.go"
for wrong in "$work/newer" "$work"; do
  if "$here/patch-tailscale.sh" "$wrong" "$work/refused" 2> /dev/null || [ -e "$work/refused" ]; then
    echo "a changed original was accepted" >&2
    exit 1
  fi
done
echo "patch-tailscale.sh replaces one file and refuses another original"
