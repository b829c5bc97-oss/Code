#!/bin/bash
# Builds LinkDesk.app on this Mac. All tools and caches stay inside this project folder.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TOOLS="$ROOT/.tools"; OUT="$ROOT/out"
mkdir -p "$TOOLS" "$OUT"
ARCH=$(uname -m); if [ "$ARCH" = "x86_64" ]; then EARCH=x64; else EARCH=arm64; fi
export npm_config_cache="$TOOLS/npm-cache" electron_config_cache="$TOOLS/electron-cache"
export npm_config_update_notifier=false

# --- Node.js (use the Mac's own if it is new enough, otherwise a private copy)
if [ -x "$TOOLS/node/bin/node" ]; then export PATH="$TOOLS/node/bin:$PATH"; fi
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  echo "== downloading Node.js"
  FILE=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | awk '{print $2}' | grep "darwin-$EARCH.tar.gz$" | head -1)
  curl -fL "https://nodejs.org/dist/latest-v22.x/$FILE" -o "$TOOLS/node.tar.gz"
  rm -rf "$TOOLS/node" && mkdir -p "$TOOLS/node" && tar -xzf "$TOOLS/node.tar.gz" -C "$TOOLS/node" --strip-components 1
  export PATH="$TOOLS/node/bin:$PATH"
fi
echo "== node $(node -v)"

cd "$ROOT/mac"
cp "$ROOT/web/controller.html" controller.html

echo "== installing Electron"
npm install --no-audit --no-fund

echo "== compiling input helper"
xcrun swiftc -O -o helper/linkdesk-input helper/input.swift

echo "== making icon"
rm -rf build && mkdir -p build/icon.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s assets/icon.png --out "build/icon.iconset/icon_${s}x${s}.png" >/dev/null
  d=$((s*2)); sips -z $d $d assets/icon.png --out "build/icon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns build/icon.iconset -o build/icon.icns

echo "== packaging"
npx @electron/packager . LinkDesk --platform=darwin --arch=$EARCH \
  --icon=build/icon.icns --extra-resource=helper/linkdesk-input \
  --app-bundle-id=com.linkdesk.mac --app-version=1.0.0 --out=dist --overwrite \
  --ignore='^/(dist|build|assets|helper)($|/)'
APP="dist/LinkDesk-darwin-$EARCH/LinkDesk.app"
codesign --force --deep --sign - "$APP"
rm -rf "$OUT/LinkDesk.app" && cp -R "$APP" "$OUT/"
echo "BUILT_OK $OUT/LinkDesk.app"
