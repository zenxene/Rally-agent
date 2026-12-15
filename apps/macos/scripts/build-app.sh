#!/usr/bin/env bash
# Assemble Rally.app from the SwiftPM build.
# Usage: build-app.sh [output-dir]   (default: apps/macos/dist)
# Optional env:
#   RALLY_SIDECAR_BUNDLE  directory containing node + server/ to embed
#   RALLY_SIGN_IDENTITY   codesign identity; default ad-hoc ("-")
#   RALLY_SWIFT_ARCH      arm64|x86_64 to cross-build (default: host arch).
#                         Cross-built apps cannot run the smoke test on the
#                         build machine; static arch checks below are the gate.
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

# macOS stock bash 3.2 treats empty arrays as unbound under set -u, so
# branch explicitly instead of expanding a possibly-empty array.
if [ -n "${RALLY_SWIFT_ARCH:-}" ]; then
  swift build -c release --arch "$RALLY_SWIFT_ARCH"
  BIN="$(swift build -c release --arch "$RALLY_SWIFT_ARCH" --show-bin-path)/RallyMac"
else
  swift build -c release
  BIN="$(swift build -c release --show-bin-path)/RallyMac"
fi

if [ -e "$APP" ]; then
  # Project rule: no rm. Move the previous bundle into a timestamped
  # backup so a failed build never destroys the last runnable app.
  BACKUP_DIR="$OUT/.backup"
  mkdir -p "$BACKUP_DIR"
  mv "$APP" "$BACKUP_DIR/Rally.app.$(date +%Y%m%d-%H%M%S)"
fi
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/RallyMac"
cp Resources/Info.plist "$APP/Contents/Info.plist"
# Mascot artwork (copy of src/renderer/src/assets/rally-mark.png);
# MascotImage.swift loads it from the bundle Resources. Unconditional:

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
# Static architecture gate: the binaries we actually execute must match the
# target arch (universal containing it is fine). node_modules carries inert
# other-platform payload, so the gate scopes to the app binary, the sidecar
# node, and node-pty's target-arch prebuild. This catches wrong-arch pieces
# in cross-builds, which otherwise fail only on a real Mac.
case "${RALLY_SWIFT_ARCH:-$(uname -m)}" in
  arm64) WANT_ARCH=arm64; PREBUILD_ARCH=arm64 ;;
  x86_64) WANT_ARCH=x86_64; PREBUILD_ARCH=x64 ;;
  *) WANT_ARCH="" ;;
esac
if [ -n "$WANT_ARCH" ]; then
  FAIL=0
  for file in "$APP/Contents/MacOS/RallyMac" \
              "$APP/Contents/Resources/sidecar/node" \
              "$APP/Contents/Resources/sidecar/node_modules/node-pty/prebuilds/darwin-$PREBUILD_ARCH/pty.node" \
              "$APP/Contents/Resources/sidecar/node_modules/node-pty/prebuilds/darwin-$PREBUILD_ARCH/spawn-helper"; do
    [ -f "$file" ] || continue
    ARCHS="$(lipo -archs "$file" 2>/dev/null || true)"
    case " $ARCHS " in
      *" $WANT_ARCH "*) ;;
      *) echo "wrong arch ($ARCHS, want $WANT_ARCH): $file" >&2; FAIL=1 ;;
    esac
  done
  [ "$FAIL" -eq 0 ] || { echo "architecture gate failed" >&2; exit 1; }
  echo "Architecture gate passed: executed binaries contain $WANT_ARCH"
fi
echo "Built $APP"

