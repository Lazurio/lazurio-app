#!/usr/bin/env bash
# Writes App/Protocol from proto/, with the generator of the very version of swift-protobuf the app
# is built with. Needs Swift, and buf from `pnpm install`. Run it after a change in proto/.
set -euo pipefail
cd "$(dirname "$0")/../../.."
ios=apps/mobile/ios
resolved=$ios/LazurioApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved
revision="$(sed -n 's/.*"revision" : "\([0-9a-f]\{40\}\)".*/\1/p' "$resolved")"
source="$PWD/.cache/swift-protobuf-$revision"
if [ ! -x "$source/.build/release/protoc-gen-swift" ]; then
  git init -q "$source"
  git -C "$source" fetch -q --depth 1 https://github.com/apple/swift-protobuf "$revision"
  git -C "$source" checkout -q FETCH_HEAD
  swift build --package-path "$source" -c release --product protoc-gen-swift
fi
node_modules/.bin/buf generate --template "{
  \"version\": \"v2\",
  \"inputs\": [{\"directory\": \"proto\"}],
  \"plugins\": [{
    \"local\": \"$source/.build/release/protoc-gen-swift\",
    \"out\": \"$ios/App/Protocol\",
    \"opt\": [\"Visibility=Internal\", \"FileNaming=DropPath\"]
  }]
}"
