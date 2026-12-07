#!/usr/bin/env bash
# Assemble Rally.app from the SwiftPM build.
# Usage: build-app.sh [output-dir]   (default: apps/macos/dist)
# Optional env:
#   RALLY_SIDECAR_BUNDLE  directory containing node + server/ to embed
#   RALLY_SIGN_IDENTITY   codesign identity; default ad-hoc ("-")
set -euo pipefail
# Resolve the output dir before cd so a relative path means what the caller
# meant (repo-root relative in CI), not apps/macos-relative.
OUT="${1:-dist}"
case "$OUT" in
  /*) ;;
  *) OUT="$PWD/$OUT" ;;
esac
cd "$(dirname "$0")/.."
APP="$OUT/Rally.app"

swift build -c release
BIN="$(swift build -c release --show-bin-path)/RallyMac"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/RallyMac"
cp Resources/Info.plist "$APP/Contents/Info.plist"

# App icon from the shared 1024px master.
if [ -f ../../build/icon.png ] && command -v iconutil >/dev/null; then
  ICONSET="$(mktemp -d)/AppIcon.iconset"
  mkdir -p "$ICONSET"
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" ../../build/icon.png --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
    double=$((size * 2))
    sips -z "$double" "$double" ../../build/icon.png --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"
fi

if [ -n "${RALLY_SIDECAR_BUNDLE:-}" ]; then
  mkdir -p "$APP/Contents/Resources/sidecar"
  cp -R "$RALLY_SIDECAR_BUNDLE"/. "$APP/Contents/Resources/sidecar/"
  chmod +x "$APP/Contents/Resources/sidecar/node"
fi

IDENTITY="${RALLY_SIGN_IDENTITY:--}"
# Sign nested Mach-O binaries first, then the bundle.
if [ -d "$APP/Contents/Resources/sidecar" ]; then
  find "$APP/Contents/Resources/sidecar" -type f -print0 | while IFS= read -r -d '' file; do
    if file "$file" | grep -q "Mach-O"; then
      codesign --force --options runtime --timestamp=none --entitlements Resources/entitlements.plist --sign "$IDENTITY" "$file"
    fi
  done
fi
# --deep also seals nested code the file scan can miss (frameworks, helper
# bundles inside node_modules), so `codesign --verify --deep --strict` passes.
codesign --force --deep --options runtime --timestamp=none --entitlements Resources/entitlements.plist --sign "$IDENTITY" "$APP"
codesign --verify --deep --strict "$APP"
if [ -f "$APP/Contents/Resources/sidecar/node" ]; then
  codesign -d --entitlements :- "$APP/Contents/Resources/sidecar/node" 2>/dev/null | grep -q "allow-jit" \
    || { echo "sidecar node is missing allow-jit entitlement" >&2; exit 1; }
fi
echo "Built $APP"
