#!/usr/bin/env bash
# Build a Linux x86_64 AppImage of the Rust studio. Does not publish a release.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)"
OUT="$ROOT/dist"
APPDIR="$OUT/OffBrandStudio.AppDir"
MODEL="$ROOT/models/selfie_segmentation_landscape.onnx"
mkdir -p "$OUT"
if [[ ! -f "$MODEL" ]]; then
  echo "selfie model is missing: $MODEL" >&2
  exit 1
fi
cargo build --release
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/share/applications" "$APPDIR/usr/share/icons/hicolor/256x256/apps" \
  "$APPDIR/usr/share/obst-studio/models"
cp "$ROOT/target/release/obst-studio" "$APPDIR/usr/bin/obst-studio"
# Bundle the shared libraries the studio links, plus ffmpeg when the build host has it.
mkdir -p "$APPDIR/usr/lib"
if command -v ldd >/dev/null; then
  ldd "$APPDIR/usr/bin/obst-studio" | awk '/=> \// {print $3}' | while read -r lib; do
    case "$lib" in
      */ld-linux*|*/libc.so*|*/libm.so*|*/libdl.so*|*/libpthread.so*|*/librt.so*|*/libgcc_s.so*|*/libstdc++.so*) continue ;;
    esac
    cp -L "$lib" "$APPDIR/usr/lib/" || true
  done
fi
if command -v ffmpeg >/dev/null; then
  mkdir -p "$APPDIR/usr/bin"
  cp -L "$(command -v ffmpeg)" "$APPDIR/usr/bin/ffmpeg" || true
fi
cp "$MODEL" "$APPDIR/usr/share/obst-studio/models/selfie_segmentation_landscape.onnx"
if [[ -f "$ROOT/models/rnnoise-sh.rnnn" ]]; then
  cp "$ROOT/models/rnnoise-sh.rnnn" "$APPDIR/usr/share/obst-studio/models/rnnoise-sh.rnnn"
fi
if [[ -f "$ROOT/models/LICENSE.txt" ]]; then
  cp "$ROOT/models/LICENSE.txt" "$APPDIR/usr/share/obst-studio/models/LICENSE.txt"
fi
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
StartupWMClass=obst-studio
Categories=AudioVideo;
Terminal=false
EOF
cp "$APPDIR/obst-studio.desktop" "$APPDIR/usr/share/applications/obst-studio.desktop"
cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
export APPDIR="${APPDIR:-$HERE}"
export LD_LIBRARY_PATH="$HERE/usr/lib:${LD_LIBRARY_PATH:-}"
export PATH="$HERE/usr/bin:$PATH"
exec "$HERE/usr/bin/obst-studio" "$@"
EOF
chmod +x "$APPDIR/AppRun" "$APPDIR/usr/bin/obst-studio"

TOOL="$OUT/appimagetool-x86_64.AppImage"
if [[ ! -x "$TOOL" ]]; then
  curl -fsSL -o "$TOOL" "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage"
  chmod +x "$TOOL"
fi
IMAGE="$OUT/Off-Brand-Studio-${VERSION}-x86_64.AppImage"
ARCH=x86_64 "$TOOL" --appimage-extract-and-run "$APPDIR" "$IMAGE"
bash "$ROOT/scripts/check-appimage.sh" "$IMAGE"
ls -lh "$OUT"/Off-Brand-Studio-*.AppImage
