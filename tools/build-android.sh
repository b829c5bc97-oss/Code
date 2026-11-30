#!/bin/bash
# Builds LinkDesk.apk on this Mac. All tools and caches stay inside this project folder.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TOOLS="$ROOT/.tools"; OUT="$ROOT/out"
mkdir -p "$TOOLS" "$OUT"
ARCH=$(uname -m); if [ "$ARCH" = "x86_64" ]; then JARCH=x64; else JARCH=aarch64; fi

# --- Java 17
if [ -x "$TOOLS/jdk/Contents/Home/bin/java" ]; then
  export JAVA_HOME="$TOOLS/jdk/Contents/Home"
elif JH=$(/usr/libexec/java_home -v 17 2>/dev/null); then
  export JAVA_HOME="$JH"
else
  echo "== downloading Java 17"
  curl -fL "https://api.adoptium.net/v3/binary/latest/17/ga/mac/$JARCH/jdk/hotspot/normal/eclipse" -o "$TOOLS/jdk.tar.gz"
  rm -rf "$TOOLS/jdk-x" "$TOOLS/jdk" && mkdir -p "$TOOLS/jdk-x"
  tar -xzf "$TOOLS/jdk.tar.gz" -C "$TOOLS/jdk-x"
  mv "$TOOLS"/jdk-x/*/ "$TOOLS/jdk" && rm -rf "$TOOLS/jdk-x"
  export JAVA_HOME="$TOOLS/jdk/Contents/Home"
fi
export PATH="$JAVA_HOME/bin:$PATH"
echo "== java: $JAVA_HOME"

# --- Android SDK
SDK="$TOOLS/android-sdk"
export ANDROID_HOME="$SDK" ANDROID_SDK_ROOT="$SDK" ANDROID_USER_HOME="$TOOLS/android-user" GRADLE_USER_HOME="$TOOLS/gradle"
if [ ! -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then
  echo "== downloading Android command-line tools"
  ZIP=""
  for v in 3 2 1; do
    ZIP=$(curl -fsSL "https://dl.google.com/android/repository/repository2-$v.xml" 2>/dev/null | grep -o 'commandlinetools-mac-[0-9]*_latest.zip' | sort -u | sort -t- -k3 -n | tail -1 || true)
    [ -n "$ZIP" ] && break
  done
  [ -n "$ZIP" ] || { echo "could not find Android command-line tools"; exit 1; }
  curl -fL "https://dl.google.com/android/repository/$ZIP" -o "$TOOLS/cmdline.zip"
  mkdir -p "$SDK/cmdline-tools" && rm -rf "$SDK/cmdline-tools/latest" "$SDK/cmdline-tools/cmdline-tools"
  unzip -q "$TOOLS/cmdline.zip" -d "$SDK/cmdline-tools"
  mv "$SDK/cmdline-tools/cmdline-tools" "$SDK/cmdline-tools/latest"
fi
echo "== installing Android SDK parts"
yes | "$SDK/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null 2>&1 || true
"$SDK/cmdline-tools/latest/bin/sdkmanager" "platforms;android-35" "build-tools;35.0.0" >/dev/null

cp "$ROOT/web/controller.html" "$ROOT/android/app/src/main/assets/controller.html"
cd "$ROOT/android"
echo "sdk.dir=$SDK" > local.properties
chmod +x gradlew
echo "== building APK"
./gradlew --no-daemon --console=plain assembleDebug
cp app/build/outputs/apk/debug/app-debug.apk "$OUT/LinkDesk.apk"
echo "BUILT_OK $OUT/LinkDesk.apk"
