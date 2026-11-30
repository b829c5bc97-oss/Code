#!/bin/bash
# CI build of LinkDesk.app (Apple Silicon + Intel). Run from the repo root on macOS.
set -euo pipefail
ROOT="$(pwd)"
mkdir -p "$ROOT/out"
cd mac
cp ../web/controller.html controller.html
npm install --no-audit --no-fund

echo "== input helper (universal)"
xcrun swiftc -O -target arm64-apple-macos11 -o helper/linkdesk-input-arm64 helper/input.swift
xcrun swiftc -O -target x86_64-apple-macos11 -o helper/linkdesk-input-x64 helper/input.swift
lipo -create helper/linkdesk-input-arm64 helper/linkdesk-input-x64 -output helper/linkdesk-input
rm helper/linkdesk-input-arm64 helper/linkdesk-input-x64

echo "== icon"
rm -rf build && mkdir -p build/icon.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s assets/icon.png --out "build/icon.iconset/icon_${s}x${s}.png" >/dev/null
  d=$((s*2)); sips -z $d $d assets/icon.png --out "build/icon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns build/icon.iconset -o build/icon.icns

VER="1.0.${GITHUB_RUN_NUMBER:-1}"
for ARCH in arm64 x64; do
  echo "== packaging $ARCH"
  npx @electron/packager . LinkDesk --platform=darwin --arch=$ARCH \
    --icon=build/icon.icns --extra-resource=helper/linkdesk-input \
    --app-bundle-id=com.linkdesk.mac --app-version="$VER" --out=dist --overwrite \
    --ignore='^/(dist|build|assets|helper)($|/)'
  APP="dist/LinkDesk-darwin-$ARCH/LinkDesk.app"
  codesign --force --deep --sign - "$APP"
  NAME=$([ "$ARCH" = arm64 ] && echo AppleSilicon || echo Intel)
  ditto -c -k --keepParent "$APP" "$ROOT/out/LinkDesk-Mac-$NAME.zip"
done
ls -la "$ROOT/out"
