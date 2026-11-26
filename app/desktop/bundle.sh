#!/bin/sh
set -e

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

echo "[bundle] building Studio"
bun run --cwd app/studio build

echo "[bundle] compiling server and Studio binaries"
mkdir -p app/desktop/build
bun build --compile app/server/index.ts --outfile app/desktop/build/obot-server
bun build --compile app/studio/serve.ts --outfile app/desktop/build/obot-studio

echo "[bundle] copying Studio assets"
rm -rf app/desktop/build/dist
cp -R app/studio/dist app/desktop/build/dist

echo "[bundle] copying skill bundles"
rm -rf app/desktop/build/skills
cp -R skills app/desktop/build/skills

echo "[bundle] copying source plugins"
rm -rf app/desktop/build/plugins
cp -R plugins app/desktop/build/plugins

echo "[bundle] assembling obot.app"
RELEASE="$ROOT/app/desktop/release"
APP="$RELEASE/obot.app"
ELECTRON="$ROOT/app/desktop/node_modules/electron/dist/Electron.app"
rm -rf "$RELEASE"
mkdir -p "$RELEASE"
cp -R "$ELECTRON" "$APP"

mkdir -p "$APP/Contents/Resources/app"
cp "$ROOT/app/desktop/main.cjs" "$APP/Contents/Resources/app/main.cjs"
cp "$ROOT/app/desktop/package.json" "$APP/Contents/Resources/app/package.json"
cp -R "$ROOT/app/desktop/build" "$APP/Contents/Resources/build"

mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/obot"
/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable obot" "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleName obot" "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName obot" "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.obot.desktop" "$APP/Contents/Info.plist"

# Ad-hoc signature keeps Gatekeeper from treating the local build as damaged.
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true

echo "[bundle] creating DMG"
hdiutil create -volname "obot" -srcfolder "$APP" -ov -format UDZO "$RELEASE/obot.dmg"

echo "[bundle] done: $APP"
echo "[bundle] done: $RELEASE/obot.dmg"
