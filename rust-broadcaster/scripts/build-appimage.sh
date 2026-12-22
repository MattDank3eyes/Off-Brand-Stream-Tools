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
  "$APPDIR/usr/share/obst-studio/models" "$APPDIR/usr/share/obst-studio/fonts"
cp "$ROOT/target/release/obst-studio" "$APPDIR/usr/bin/obst-studio"
# Fonts are also compiled into the binary. The copies keep text rendering
# available if a later build draws from the AppDir.
cp "$ROOT/assets/fonts/"*.ttf "$APPDIR/usr/share/obst-studio/fonts/"
# Static ffmpeg so CachyOS and LMDE do not need a matching system build.
FFMPEG_TGZ="$OUT/ffmpeg-static-amd64.tar.xz"
if [[ ! -x "$APPDIR/usr/bin/ffmpeg" ]]; then
  if [[ ! -f "$FFMPEG_TGZ" ]]; then
    curl -fsSL -o "$FFMPEG_TGZ" "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz"
  fi
  TMP_FF="$(mktemp -d)"
  tar -xJf "$FFMPEG_TGZ" -C "$TMP_FF"
  FFMPEG_BIN="$(find "$TMP_FF" -type f -name ffmpeg | head -1)"
  FFPROBE_BIN="$(find "$TMP_FF" -type f -name ffprobe | head -1)"
  cp "$FFMPEG_BIN" "$APPDIR/usr/bin/ffmpeg"
  if [[ -n "$FFPROBE_BIN" ]]; then
    cp "$FFPROBE_BIN" "$APPDIR/usr/bin/ffprobe"
  fi
  chmod +x "$APPDIR/usr/bin/ffmpeg"
  rm -rf "$TMP_FF"
fi
# parec and pactl talk to the host PipeWire/Pulse socket. Bundle them plus their
# libraries so a default CachyOS or LMDE image can capture without extra packages.
mkdir -p "$APPDIR/usr/lib"
bundle_tool() {
  local src="$1"
  local name
  name="$(basename "$src")"
  cp "$src" "$APPDIR/usr/bin/$name"
  chmod +x "$APPDIR/usr/bin/$name"
  ldd "$src" | awk '/=> \// { print $3 }' | while read -r lib; do
    case "$lib" in
      */libc.so.*|*/libm.so.*|*/libdl.so.*|*/libpthread.so.*|*/librt.so.*|*/ld-linux*.so.*) continue ;;
    esac
    cp -L "$lib" "$APPDIR/usr/lib/$(basename "$lib")"
    case "$lib" in
      */pulseaudio/*)
        mkdir -p "$APPDIR/usr/lib/pulseaudio"
        cp -L "$lib" "$APPDIR/usr/lib/pulseaudio/$(basename "$lib")"
        ;;
    esac
  done
}
if [[ -x /usr/bin/parec ]]; then
  bundle_tool /usr/bin/parec
fi
if [[ -x /usr/bin/pactl ]]; then
  bundle_tool /usr/bin/pactl
fi
if [[ ! -x "$APPDIR/usr/bin/parec" ]]; then
  echo "parec is required in the AppImage" >&2
  exit 1
fi
# Per-app audio uses pw-record. Bundle it with PipeWire libraries and SPA plugins
# so a default CachyOS or LMDE install can capture one application.
if [[ -x /usr/bin/pw-record ]]; then
  bundle_tool /usr/bin/pw-record
  for spa in /usr/lib/x86_64-linux-gnu/spa-0.2 /usr/lib/spa-0.2; do
    if [[ -d "$spa" ]]; then
      mkdir -p "$APPDIR/usr/lib/spa-0.2"
      cp -a "$spa/." "$APPDIR/usr/lib/spa-0.2/"
    fi
  done
  for mods in /usr/lib/x86_64-linux-gnu/pipewire-0.3 /usr/lib/pipewire-0.3; do
    if [[ -d "$mods" ]]; then
      mkdir -p "$APPDIR/usr/lib/pipewire-0.3"
      cp -a "$mods/." "$APPDIR/usr/lib/pipewire-0.3/"
    fi
  done
fi
if [[ ! -x "$APPDIR/usr/bin/pw-record" ]]; then
  echo "pw-record is required in the AppImage" >&2
  exit 1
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
export PATH="$HERE/usr/bin:$PATH"
export LD_LIBRARY_PATH="$HERE/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export SPA_PLUGIN_DIR="$HERE/usr/lib/spa-0.2"
export PIPEWIRE_MODULE_DIR="$HERE/usr/lib/pipewire-0.3"
export OBST_FFMPEG="$HERE/usr/bin/ffmpeg"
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
