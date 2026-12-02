#!/bin/sh
# Builds "LSC Publisher.app" into desktop-publisher/dist/ (gitignored).
#   sh build-app.sh            release build
#   sh build-app.sh --open     …and open it
# The build itself goes in ~/Library/Caches, not this folder: it sits in Google Drive.
set -eu
cd "$(dirname "$0")"

BUILD="${LSC_PUBLISHER_BUILD:-$HOME/Library/Caches/lsc-publisher-build}"
APP="dist/LSC Publisher.app"

# With only the Command Line Tools (no Xcode), the macOS 27 SDK can't build SwiftUI's
# @State (its macro plugin ships with Xcode alone): build against the newest 26.x SDK.
if [ -z "${SDKROOT:-}" ] && [ "$(xcode-select -p)" = "/Library/Developer/CommandLineTools" ]; then
  SDK26=$(ls -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.*.sdk 2>/dev/null | sort -V | tail -1)
  if [ -n "$SDK26" ]; then export SDKROOT="$SDK26"; echo "Building against $(basename "$SDK26") (no Xcode)"; fi
fi

swift build -c release --scratch-path "$BUILD"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BUILD/release/LSCPublisher" "$APP/Contents/MacOS/LSCPublisher"
cp Resources/Info.plist "$APP/Contents/Info.plist"
# Signed for this Mac only (ad hoc): it was built here, so Gatekeeper lets it open.
codesign --force --sign - "$APP"

echo "Built $(pwd)/$APP"
if [ "${1:-}" = "--open" ]; then open "$APP"; fi
