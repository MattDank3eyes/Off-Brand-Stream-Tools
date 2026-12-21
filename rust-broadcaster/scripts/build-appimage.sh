#!/usr/bin/env bash
# Build a Linux x86_64 AppImage of the Rust studio. Does not publish a release.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)"
OUT="$ROOT/dist"
APPDIR="$OUT/OffBrandStudio.AppDir"
mkdir -p "$OUT"
cargo build --release
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/share/applications" "$APPDIR/usr/share/icons/hicolor/256x256/apps"
cp "$ROOT/target/release/obst-studio" "$APPDIR/usr/bin/obst-studio"
if [[ -f "$ROOT/../desktop/assets/icon.png" ]]; then
  cp "$ROOT/../desktop/assets/icon.png" "$APPDIR/obst-studio.png"
  cp "$ROOT/../desktop/assets/icon.png" "$APPDIR/usr/share/icons/hicolor/256x256/apps/obst-studio.png"
fi
cat > "$APPDIR/obst-studio.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Off-Brand Studio
Comment=Off-Brand Stream Tools broadcaster
Exec=obst-studio
Icon=obst-studio
Categories=AudioVideo;
Terminal=false
EOF
cp "$APPDIR/obst-studio.desktop" "$APPDIR/usr/share/applications/obst-studio.desktop"
cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/usr/bin/obst-studio" "$@"
EOF
chmod +x "$APPDIR/AppRun" "$APPDIR/usr/bin/obst-studio"

TOOL="$OUT/appimagetool-x86_64.AppImage"
if [[ ! -x "$TOOL" ]]; then
  curl -fsSL -o "$TOOL" "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage"
  chmod +x "$TOOL"
fi
ARCH=x86_64 "$TOOL" --appimage-extract-and-run "$APPDIR" "$OUT/Off-Brand-Studio-${VERSION}-x86_64.AppImage"
ls -lh "$OUT"/Off-Brand-Studio-*.AppImage
