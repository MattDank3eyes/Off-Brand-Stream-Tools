#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)"
OUT="$ROOT/dist"
APPDIR="$OUT/OffBrandStudio.AppDir"
MODEL="$ROOT/models/selfie_multiclass_256x256.onnx"
WHISPER_MODEL="$ROOT/models/ggml-tiny.en-q5_1.bin"
mkdir -p "$OUT"
if [[ ! -f "$MODEL" ]]; then
  echo "selfie multiclass model is missing: $MODEL" >&2
  exit 1
fi
if [[ ! -f "$WHISPER_MODEL" ]]; then
  echo "whisper tiny.en model is missing: $WHISPER_MODEL" >&2
  exit 1
fi
bundle_fallback_deps() {
  local root="$1"
  local changed=1
  local so need base found
  while [[ "$changed" -eq 1 ]]; do
    changed=0
    while IFS= read -r so; do
      while IFS= read -r need; do
        case "$need" in
          libc.so.*|libm.so.*|libdl.so.*|libpthread.so.*|librt.so.*|ld-linux*.so.*) continue ;;
        esac
        if [[ -e "$root/$need" || -e "$APPDIR/usr/lib/$need" ]] || find "$root" -name "$need" -print -quit | grep -q .; then
          continue
        fi
        found=""
        for base in /usr/lib/x86_64-linux-gnu /usr/lib /usr/lib64; do
          if [[ -e "$base/$need" ]]; then
            found="$base/$need"
            break
          fi
        done
        if [[ -z "$found" ]]; then
          echo "PipeWire fallback needs $need, required by $so" >&2
          exit 1
        fi
        cp -L "$found" "$root/$need"
        changed=1
      done < <(readelf -d "$so" | awk '/NEEDED/ { gsub(/[\[\]]/, "", $NF); print $NF }')
    done < <(find "$root" -type f \( -name '*.so' -o -name '*.so.*' \))
  done
}

export CMAKE_TOOLCHAIN_FILE="$ROOT/cmake/portable-ggml.cmake"
cargo build --release
mapfile -t GGML_LIBS < <(find "$ROOT/target/release/build" -path '*whisper-rs-sys*' \( -name 'libggml*.a' -o -name 'libwhisper.a' \) -print)
bash "$ROOT/scripts/check-portable-cpu.sh" "${GGML_LIBS[@]}"
CHECK_ZMM=0 bash "$ROOT/scripts/check-portable-cpu.sh" "$ROOT/target/release/obst-studio"
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/share/applications" "$APPDIR/usr/share/icons/hicolor/256x256/apps" \
  "$APPDIR/usr/share/obst-studio/models" "$APPDIR/usr/share/obst-studio/fonts"
cp "$ROOT/target/release/obst-studio" "$APPDIR/usr/bin/obst-studio"
mkdir -p "$APPDIR/usr/lib"
if [[ ! -e "$ROOT/target/release/libobst_webkit_preload.so" ]]; then
  echo "Browser Source audio needs libobst_webkit_preload.so" >&2
  exit 1
fi
cp "$ROOT/target/release/libobst_webkit_preload.so" "$APPDIR/usr/lib/libobst_webkit_preload.so"
cp "$ROOT/target/release/chatterbox" "$APPDIR/usr/bin/chatterbox"
cp "$ROOT/assets/fonts/"*.ttf "$APPDIR/usr/share/obst-studio/fonts/"
if [[ ! -x /usr/bin/ffmpeg ]]; then
  echo "A working ffmpeg is required to bundle the AppImage" >&2
  exit 1
fi
FFMPEG_ROOT="$APPDIR/usr/lib/ffmpeg"
mkdir -p "$FFMPEG_ROOT/bin" "$FFMPEG_ROOT/lib"
bundle_ffmpeg_libs() {
  local file="$1"
  local lib name
  [[ -e "$file" ]] || return 0
  while IFS= read -r lib; do
    name="$(basename "$lib")"
    case "$name" in
      libc.so.*|libm.so.*|libdl.so.*|libpthread.so.*|librt.so.*|ld-linux*.so.*|libresolv.so.*) continue ;;
    esac
    if [[ -e "$FFMPEG_ROOT/lib/$name" ]]; then
      continue
    fi
    cp -L "$lib" "$FFMPEG_ROOT/lib/$name"
    bundle_ffmpeg_libs "$FFMPEG_ROOT/lib/$name"
  done < <(ldd "$file" | awk '/=> \// { print $3 }')
}
write_ffmpeg_wrapper() {
  local name="$1"
  cat > "$APPDIR/usr/bin/$name" <<EOF
#!/bin/sh
HERE="\$(dirname "\$(readlink -f "\$0")")"
LIBDIR="\$HERE/../lib/ffmpeg/lib"
LD_LIBRARY_PATH="\$LIBDIR\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}" exec "\$HERE/../lib/ffmpeg/bin/$name" "\$@"
EOF
  chmod +x "$APPDIR/usr/bin/$name"
  if [[ "$(head -n 1 "$APPDIR/usr/bin/$name")" != '#!/bin/sh' ]]; then
    echo "$name wrapper must start with #!/bin/sh" >&2
    exit 1
  fi
}
cp /usr/bin/ffmpeg "$FFMPEG_ROOT/bin/ffmpeg"
chmod +x "$FFMPEG_ROOT/bin/ffmpeg"
bundle_ffmpeg_libs "$FFMPEG_ROOT/bin/ffmpeg"
write_ffmpeg_wrapper ffmpeg
if [[ -x /usr/bin/ffprobe ]]; then
  cp /usr/bin/ffprobe "$FFMPEG_ROOT/bin/ffprobe"
  chmod +x "$FFMPEG_ROOT/bin/ffprobe"
  bundle_ffmpeg_libs "$FFMPEG_ROOT/bin/ffprobe"
  write_ffmpeg_wrapper ffprobe
fi
shopt -s nullglob
AVCODEC_LIBS=("$FFMPEG_ROOT/lib"/libavcodec.so.*)
shopt -u nullglob
if ((${#AVCODEC_LIBS[@]} == 0)); then
  echo "Private ffmpeg libraries are missing libavcodec" >&2
  exit 1
fi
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
FALLBACK="$APPDIR/usr/lib/pipewire-fallback"
if [[ -x /usr/bin/pw-record ]]; then
  bundle_tool /usr/bin/pw-record
  mkdir -p "$FALLBACK/spa-0.2" "$FALLBACK/pipewire-0.3"
  for spa in /usr/lib/x86_64-linux-gnu/spa-0.2 /usr/lib/spa-0.2 /usr/lib64/spa-0.2; do
    if [[ -d "$spa" ]]; then
      cp -a "$spa/." "$FALLBACK/spa-0.2/"
    fi
  done
  for mods in /usr/lib/x86_64-linux-gnu/pipewire-0.3 /usr/lib/pipewire-0.3 /usr/lib64/pipewire-0.3; do
    if [[ -d "$mods" ]]; then
      cp -a "$mods/." "$FALLBACK/pipewire-0.3/"
    fi
  done
  shopt -s nullglob
  for lib in "$APPDIR/usr/lib"/libpipewire*.so* "$APPDIR/usr/lib"/libspa*.so*; do
    mv "$lib" "$FALLBACK/"
  done
  shopt -u nullglob
  if [[ ! -e "$FALLBACK/libpipewire-0.3.so.0" ]]; then
    for lib in /usr/lib/x86_64-linux-gnu/libpipewire-0.3.so.0 /usr/lib/libpipewire-0.3.so.0 /usr/lib64/libpipewire-0.3.so.0; do
      if [[ -e "$lib" ]]; then
        cp -L "$lib" "$FALLBACK/libpipewire-0.3.so.0"
        break
      fi
    done
  fi
  bundle_fallback_deps "$FALLBACK"
fi
if [[ ! -x "$APPDIR/usr/bin/pw-record" ]]; then
  echo "pw-record is required in the AppImage" >&2
  exit 1
fi
if [[ ! -e "$FALLBACK/libpipewire-0.3.so.0" ]]; then
  echo "PipeWire fallback is missing libpipewire-0.3.so.0" >&2
  exit 1
fi
WEBKIT="$APPDIR/usr/lib/webkit-fallback"
mkdir -p "$WEBKIT/webkit2gtk-4.1/injected-bundle"
copy_webkit_lib() {
  local name="$1"
  local found=""
  for base in /usr/lib/x86_64-linux-gnu /usr/lib /usr/lib64; do
    if [[ -e "$base/$name" ]]; then
      found="$base/$name"
      break
    fi
  done
  if [[ -z "$found" ]]; then
    echo "WebKitGTK fallback needs $name" >&2
    exit 1
  fi
  cp -L "$found" "$WEBKIT/$name"
}
copy_webkit_lib libwebkit2gtk-4.1.so.0
copy_webkit_lib libjavascriptcoregtk-4.1.so.0
for helper in WebKitNetworkProcess WebKitWebProcess WebKitGPUProcess; do
  src=""
  for base in /usr/lib/x86_64-linux-gnu/webkit2gtk-4.1 /usr/lib/webkit2gtk-4.1 /usr/lib64/webkit2gtk-4.1; do
    if [[ -x "$base/$helper" ]]; then
      src="$base/$helper"
      break
    fi
  done
  if [[ -z "$src" ]]; then
    echo "WebKitGTK fallback needs $helper" >&2
    exit 1
  fi
  cp "$src" "$WEBKIT/webkit2gtk-4.1/$helper"
  chmod +x "$WEBKIT/webkit2gtk-4.1/$helper"
done
bundle_src=""
for base in /usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/injected-bundle /usr/lib/webkit2gtk-4.1/injected-bundle /usr/lib64/webkit2gtk-4.1/injected-bundle; do
  if [[ -d "$base" ]]; then
    bundle_src="$base"
    break
  fi
done
if [[ -z "$bundle_src" ]]; then
  echo "WebKitGTK fallback needs the injected bundle" >&2
  exit 1
fi
cp -a "$bundle_src/." "$WEBKIT/webkit2gtk-4.1/injected-bundle/"
bundle_fallback_deps "$WEBKIT"
GST="$APPDIR/usr/lib/gstreamer-1.0"
mkdir -p "$GST"
copy_gst_plugin() {
  local name="$1"
  local found=""
  for base in /usr/lib/x86_64-linux-gnu/gstreamer-1.0 /usr/lib/gstreamer-1.0 /usr/lib64/gstreamer-1.0; do
    if [[ -e "$base/$name" ]]; then
      found="$base/$name"
      break
    fi
  done
  if [[ -z "$found" ]]; then
    echo "GStreamer bundle needs $name" >&2
    exit 1
  fi
  cp -L "$found" "$GST/$name"
}
for plugin in \
  libgstautodetect.so \
  libgstpulseaudio.so \
  libgstpipewire.so \
  libgstplayback.so \
  libgstcoreelements.so \
  libgsttypefindfunctions.so \
  libgstaudioconvert.so \
  libgstaudioresample.so \
  libgstvolume.so \
  libgstaudioparsers.so \
  libgstmpg123.so \
  libgstid3demux.so \
  libgstwavparse.so \
  libgstogg.so \
  libgstvorbis.so \
  libgstopus.so \
  libgstflac.so \
  libgstmatroska.so \
  libgstisomp4.so \
  libgstapp.so \
  libgstaudiofx.so \
  libgstalaw.so \
  libgstmulaw.so
do
  copy_gst_plugin "$plugin"
done
if [[ -e /usr/lib/x86_64-linux-gnu/gstreamer-1.0/libgstvpx.so ]]; then
  copy_gst_plugin libgstvpx.so
fi
scanner=""
for base in /usr/lib/x86_64-linux-gnu/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner /usr/libexec/gstreamer-1.0/gst-plugin-scanner /usr/lib/gstreamer-1.0/gst-plugin-scanner; do
  if [[ -x "$base" ]]; then
    scanner="$base"
    break
  fi
done
if [[ -z "$scanner" ]]; then
  echo "GStreamer bundle needs gst-plugin-scanner" >&2
  exit 1
fi
mkdir -p "$APPDIR/usr/lib/gstreamer-1.0/helpers"
cp "$scanner" "$APPDIR/usr/lib/gstreamer-1.0/helpers/gst-plugin-scanner"
chmod +x "$APPDIR/usr/lib/gstreamer-1.0/helpers/gst-plugin-scanner"
shopt -s nullglob
for leaked in \
  "$APPDIR/usr/lib"/libglib-2.0.so* \
  "$APPDIR/usr/lib"/libgobject-2.0.so* \
  "$APPDIR/usr/lib"/libgio-2.0.so* \
  "$APPDIR/usr/lib"/libgmodule-2.0.so* \
  "$APPDIR/usr/lib"/libgstreamer-1.0.so* \
  "$GST"/libglib-2.0.so* \
  "$GST"/libgobject-2.0.so* \
  "$GST"/libgio-2.0.so* \
  "$GST"/libgmodule-2.0.so* \
  "$GST"/libgstreamer-1.0.so*
do
  echo "host WebKit library must not be bundled: $leaked" >&2
  exit 1
done
shopt -u nullglob
shopt -s nullglob
for leaked in "$APPDIR/usr/lib"/libsharpyuv* "$APPDIR/usr/lib"/libavcodec* "$APPDIR/usr/lib"/libavformat* "$APPDIR/usr/lib"/libavutil* "$APPDIR/usr/lib"/libavfilter* "$APPDIR/usr/lib"/libavdevice* "$APPDIR/usr/lib"/libswscale* "$APPDIR/usr/lib"/libswresample* "$APPDIR/usr/lib"/libpostproc*; do
  echo "ffmpeg library leaked into usr/lib: $leaked" >&2
  exit 1
done
shopt -u nullglob
cp "$MODEL" "$APPDIR/usr/share/obst-studio/models/selfie_multiclass_256x256.onnx"
cp "$WHISPER_MODEL" "$APPDIR/usr/share/obst-studio/models/ggml-tiny.en-q5_1.bin"
if [[ -f "$ROOT/models/rnnoise-sh.rnnn" ]]; then
  cp "$ROOT/models/rnnoise-sh.rnnn" "$APPDIR/usr/share/obst-studio/models/rnnoise-sh.rnnn"
fi
if [[ -f "$ROOT/models/LICENSE.txt" ]]; then
  cp "$ROOT/models/LICENSE.txt" "$APPDIR/usr/share/obst-studio/models/LICENSE.txt"
fi
if [[ -f "$ROOT/models/Apache-2.0.txt" ]]; then
  cp "$ROOT/models/Apache-2.0.txt" "$APPDIR/usr/share/obst-studio/models/Apache-2.0.txt"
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
cleaned=""
oldifs=$IFS
IFS=:
for part in ${LD_LIBRARY_PATH:-}; do
  case "$part" in
    /tmp/.mount_*) ;;
    "") ;;
    *) cleaned="${cleaned:+$cleaned:}$part" ;;
  esac
done
IFS=$oldifs
export LD_LIBRARY_PATH="$HERE/usr/lib${cleaned:+:$cleaned}"
host_pipewire=0
for libdir in /usr/lib /usr/lib64 /usr/lib/x86_64-linux-gnu; do
  if [ -e "$libdir/libpipewire-0.3.so.0" ] && [ -d "$libdir/pipewire-0.3" ] && [ -d "$libdir/spa-0.2" ]; then
    host_pipewire=1
    break
  fi
done
if [ "$host_pipewire" -eq 0 ]; then
  export LD_LIBRARY_PATH="$HERE/usr/lib/pipewire-fallback:$HERE/usr/lib/pipewire-fallback/pipewire-0.3:$LD_LIBRARY_PATH"
  export SPA_PLUGIN_DIR="$HERE/usr/lib/pipewire-fallback/spa-0.2"
  export PIPEWIRE_MODULE_DIR="$HERE/usr/lib/pipewire-fallback/pipewire-0.3"
else
  unset SPA_PLUGIN_DIR PIPEWIRE_MODULE_DIR
fi
export OBST_FFMPEG="$HERE/usr/bin/ffmpeg"
if [ -e "$HERE/usr/lib/libobst_webkit_preload.so" ]; then
  export LD_PRELOAD="$HERE/usr/lib/libobst_webkit_preload.so${LD_PRELOAD:+:$LD_PRELOAD}"
fi
host_webkit=0
for libdir in /usr/lib /usr/lib64 /usr/lib/x86_64-linux-gnu; do
  if [ -e "$libdir/libwebkit2gtk-4.1.so.0" ]; then
    host_webkit=1
    break
  fi
done
if [ "$host_webkit" -eq 0 ] && [ -e "$HERE/usr/lib/webkit-fallback/libwebkit2gtk-4.1.so.0" ]; then
  export LD_LIBRARY_PATH="$HERE/usr/lib/webkit-fallback:$LD_LIBRARY_PATH"
  export WEBKIT_EXEC_PATH="$HERE/usr/lib/webkit-fallback/webkit2gtk-4.1"
  export WEBKIT_INJECTED_BUNDLE_PATH="$HERE/usr/lib/webkit-fallback/webkit2gtk-4.1/injected-bundle"
fi
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export WEBKIT_DISABLE_COMPOSITING_MODE=1
if [ -d "$HERE/usr/lib/gstreamer-1.0" ]; then
  export GST_PLUGIN_PATH="$HERE/usr/lib/gstreamer-1.0${GST_PLUGIN_PATH:+:$GST_PLUGIN_PATH}"
fi
host_gst_scanner=0
for scanner in \
  /usr/libexec/gstreamer-1.0/gst-plugin-scanner \
  /usr/lib/gstreamer-1.0/gst-plugin-scanner \
  /usr/lib/x86_64-linux-gnu/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner \
  /usr/lib/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner \
  /usr/lib64/gstreamer-1.0/gst-plugin-scanner
do
  if [ -x "$scanner" ]; then
    host_gst_scanner=1
    break
  fi
done
if [ "$host_gst_scanner" -eq 0 ] && [ -x "$HERE/usr/lib/gstreamer-1.0/helpers/gst-plugin-scanner" ]; then
  export GST_PLUGIN_SCANNER="$HERE/usr/lib/gstreamer-1.0/helpers/gst-plugin-scanner"
fi
exec "$HERE/usr/bin/obst-studio" "$@"
EOF
chmod +x "$APPDIR/AppRun" "$APPDIR/usr/bin/obst-studio"
if [[ "$(head -n 1 "$APPDIR/AppRun")" != '#!/bin/sh' ]]; then
  echo "AppRun must start with #!/bin/sh" >&2
  exit 1
fi
if [[ ! -x "$APPDIR/AppRun" ]]; then
  echo "AppRun is not executable" >&2
  exit 1
fi

TOOL="$OUT/appimagetool-x86_64.AppImage"
if [[ ! -x "$TOOL" ]]; then
  curl -fsSL -o "$TOOL" "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage"
  chmod +x "$TOOL"
fi
IMAGE="$OUT/Off-Brand-Studio-${VERSION}-x86_64.AppImage"
ARCH=x86_64 "$TOOL" --appimage-extract-and-run "$APPDIR" "$IMAGE"
bash "$ROOT/scripts/check-appimage.sh" "$IMAGE"
bash "$ROOT/scripts/smoke-appimage-launch.sh" "$IMAGE"
ls -lh "$OUT"/Off-Brand-Studio-*.AppImage
