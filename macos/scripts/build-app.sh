#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="AgentPulse"
APP_BUNDLE="$ROOT/.build/${APP_NAME}.app"
CONFIG="${1:-debug}"

echo "Building AgentPulseNotch ($CONFIG)..."
swift build --package-path "$ROOT" -c "$CONFIG"

BIN_DIR="$(swift build --package-path "$ROOT" -c "$CONFIG" --show-bin-path)"
BIN_PATH="$BIN_DIR/AgentPulseNotch"
STAGING_BUNDLE="$ROOT/.build/.staging/${APP_NAME}.app"

rm -rf "$STAGING_BUNDLE"
mkdir -p "$STAGING_BUNDLE/Contents/MacOS" "$STAGING_BUNDLE/Contents/Resources"
cp "$BIN_PATH" "$STAGING_BUNDLE/Contents/MacOS/$APP_NAME"
chmod +x "$STAGING_BUNDLE/Contents/MacOS/$APP_NAME"
if [ -d "$ROOT/Resources" ]; then
  cp -R "$ROOT/Resources/." "$STAGING_BUNDLE/Contents/Resources/"
fi

cat > "$STAGING_BUNDLE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleExecutable</key>
  <string>AgentPulse</string>
  <key>CFBundleIdentifier</key>
  <string>com.agentpulse.notch</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Vigil</string>
  <key>CFBundleDisplayName</key>
  <string>Vigil</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIconName</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

mkdir -p "$APP_BUNDLE"
rsync -a --delete "$STAGING_BUNDLE/" "$APP_BUNDLE/"
rm -rf "$STAGING_BUNDLE"

SIGN_IDENTITY="${CODESIGN_IDENTITY:-}"
if [ -z "$SIGN_IDENTITY" ]; then
  SIGN_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null \
    | grep -v 'REVOKED' \
    | awk '/Apple Development:|Local Dev/ { print $2; exit }')"
fi

if [ -z "$SIGN_IDENTITY" ]; then
  echo "Error: no valid anchored codesigning certificate found (ad-hoc signing is forbidden)." >&2
  exit 1
fi

codesign --force --deep --sign "$SIGN_IDENTITY" "$APP_BUNDLE"
REQ_OUT="$(codesign -d -r- "$APP_BUNDLE" 2>&1 || true)"
if echo "$REQ_OUT" | grep -q 'cdhash'; then
  echo "Error: codesign requirement still contains cdhash: $REQ_OUT" >&2
  exit 1
fi

echo "Built & signed app bundle (in-place): $APP_BUNDLE ($SIGN_IDENTITY)"
