#!/usr/bin/env bash
set -euo pipefail
IMAGE="${1:?AppImage path}"
if [[ ! -f "$IMAGE" ]]; then
  echo "AppImage not found: $IMAGE" >&2
  exit 1
fi
IMAGE="$(cd "$(dirname "$IMAGE")" && pwd)/$(basename "$IMAGE")"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
(
  cd "$TMP"
  "$IMAGE" --appimage-extract >/dev/null
)
ROOT="$TMP/squashfs-root"
if [[ "$(head -n 1 "$ROOT/AppRun")" != '#!/bin/sh' ]]; then
  echo "AppRun must start with #!/bin/sh" >&2
  exit 1
fi
if [[ ! -x "$ROOT/AppRun" ]]; then
  echo "AppRun is not executable" >&2
  exit 1
fi
MODEL="$ROOT/usr/share/obst-studio/models/selfie_multiclass_256x256.onnx"
if [[ ! -f "$MODEL" ]]; then
  echo "AppImage is missing usr/share/obst-studio/models/selfie_multiclass_256x256.onnx" >&2
  exit 1
fi
if [[ ! -s "$MODEL" ]]; then
  echo "AppImage selfie multiclass model is empty" >&2
  exit 1
fi
WHISPER="$ROOT/usr/share/obst-studio/models/ggml-tiny.en-q5_1.bin"
if [[ ! -s "$WHISPER" ]]; then
  echo "AppImage is missing the offline whisper tiny.en voice model" >&2
  exit 1
fi
if [[ ! -x "$ROOT/usr/bin/chatterbox" ]]; then
  echo "AppImage is missing usr/bin/chatterbox" >&2
  exit 1
fi
if [[ ! -x "$ROOT/usr/bin/ffmpeg" ]]; then
  echo "AppImage is missing usr/bin/ffmpeg" >&2
  exit 1
fi
if [[ "$(head -n 1 "$ROOT/usr/bin/ffmpeg")" != '#!/bin/sh' ]]; then
  echo "usr/bin/ffmpeg must be a #!/bin/sh wrapper" >&2
  exit 1
fi
if [[ ! -x "$ROOT/usr/lib/ffmpeg/bin/ffmpeg" ]]; then
  echo "AppImage is missing usr/lib/ffmpeg/bin/ffmpeg" >&2
  exit 1
fi
if [[ -x "$ROOT/usr/bin/ffprobe" ]]; then
  if [[ "$(head -n 1 "$ROOT/usr/bin/ffprobe")" != '#!/bin/sh' ]]; then
    echo "usr/bin/ffprobe must be a #!/bin/sh wrapper" >&2
    exit 1
  fi
  if [[ ! -x "$ROOT/usr/lib/ffmpeg/bin/ffprobe" ]]; then
    echo "AppImage is missing usr/lib/ffmpeg/bin/ffprobe" >&2
    exit 1
  fi
fi
shopt -s nullglob
LEAKED=("$ROOT/usr/lib"/libsharpyuv* "$ROOT/usr/lib"/libavcodec*)
shopt -u nullglob
if ((${#LEAKED[@]})); then
  echo "AppImage usr/lib must not contain ffmpeg libraries:" >&2
  printf '%s\n' "${LEAKED[@]}" >&2
  exit 1
fi
mapfile -t CPU_FILES < <(find "$ROOT/usr/bin" "$ROOT/usr/lib" -type f \( -name 'obst-studio' -o -name 'ffmpeg' -o -name 'ffprobe' -o -name '*.so' -o -name '*.so.*' \) -print | while IFS= read -r file; do
  if [[ "$(head -c 4 "$file")" == $'\x7fELF' ]]; then
    printf '%s\n' "$file"
  fi
done)
CHECK_ZMM=0 bash "$(dirname "$0")/check-portable-cpu.sh" "${CPU_FILES[@]}"
SMOKE_TS="$(mktemp --suffix=.ts)"
SMOKE_FLV="$(mktemp --suffix=.flv)"
if ! "$ROOT/usr/bin/ffmpeg" -y -hide_banner -loglevel error \
  -f lavfi -i testsrc=size=320x240:rate=30 \
  -f lavfi -i sine=frequency=1000:sample_rate=48000 \
  -c:v libx264 -preset ultrafast -tune zerolatency -pix_fmt yuv420p \
  -c:a aac -ar 48000 -ac 2 -t 1 -f mpegts "$SMOKE_TS"; then
  echo "AppImage ffmpeg could not write a libx264 MPEG-TS sample" >&2
  rm -f "$SMOKE_TS" "$SMOKE_FLV"
  exit 1
fi
set +e
cat "$SMOKE_TS" | "$ROOT/usr/bin/ffmpeg" -y -hide_banner -loglevel error -probesize 500000 -analyzeduration 500000 \
  -f mpegts -i pipe:0 -map 0:v:0 -map 0:a:0 -c copy -bsf:a aac_adtstoasc -flush_packets 1 -f flv "$SMOKE_FLV"
SMOKE_STATUS=$?
set -e
rm -f "$SMOKE_TS"
if [[ "$SMOKE_STATUS" -ne 0 ]]; then
  echo "AppImage ffmpeg MPEG-TS to FLV remux failed with exit $SMOKE_STATUS" >&2
  rm -f "$SMOKE_FLV"
  exit 1
fi
if [[ ! -x "$ROOT/usr/bin/ffprobe" ]]; then
  echo "AppImage is missing usr/bin/ffprobe" >&2
  rm -f "$SMOKE_FLV"
  exit 1
fi
SMOKE_AUDIO="$("$ROOT/usr/bin/ffprobe" -v error -select_streams a:0 -show_entries stream=codec_name,sample_rate,channels -of csv=p=0 "$SMOKE_FLV")"
if [[ "$SMOKE_AUDIO" != "aac,48000,2" ]]; then
  echo "AppImage FLV remux audio was '$SMOKE_AUDIO', expected aac,48000,2" >&2
  rm -f "$SMOKE_FLV"
  exit 1
fi
if ! python3 - "$SMOKE_FLV" <<'PY'
import sys
path = sys.argv[1]
data = open(path, "rb").read()
if len(data) < 13 or data[:3] != b"FLV":
    raise SystemExit(1)
i = 13
while i + 11 <= len(data):
    tag_type = data[i]
    size = (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3]
    body = i + 11
    if body + size > len(data):
        raise SystemExit(1)
    if tag_type == 8 and size >= 4:
        sound_format = data[body] >> 4
        aac_packet_type = data[body + 1]
        raise SystemExit(0 if sound_format == 10 and aac_packet_type == 0 else 1)
    i = body + size + 4
raise SystemExit(1)
PY
then
  echo "AppImage FLV remux is missing the AAC sequence header" >&2
  rm -f "$SMOKE_FLV"
  exit 1
fi
rm -f "$SMOKE_FLV"
if [[ ! -x "$ROOT/usr/bin/parec" ]]; then
  echo "AppImage is missing usr/bin/parec" >&2
  exit 1
fi
if [[ ! -x "$ROOT/usr/bin/pw-record" ]]; then
  echo "AppImage is missing usr/bin/pw-record" >&2
  exit 1
fi
if [[ ! -f "$ROOT/usr/share/obst-studio/fonts/Inter-Regular.ttf" ]]; then
  echo "AppImage is missing bundled fonts" >&2
  exit 1
fi
mapfile -t BAD < <(find "$ROOT" \( \
  -iname 'account-session.json' -o \
  -iname 'stream-keys.json' -o \
  -iname 'app-secret' -o \
  -iname 'app-secret.enc' -o \
  -iname 'Cookies' -o \
  -iname 'Cookies-journal' -o \
  -iname '*.enc' -o \
  -iname 'login.log' -o \
  -iname 'mcp-token' -o \
  -iname 'mcp-endpoint.json' -o \
  -iname 'connected-agents.json' -o \
  -iname 'dock-webview-data' \
\) -print)
if ((${#BAD[@]})); then
  echo "AppImage contains session or credential files:" >&2
  printf '%s\n' "${BAD[@]}" >&2
  exit 1
fi
FALLBACK="$ROOT/usr/lib/pipewire-fallback"
if [[ ! -e "$FALLBACK/libpipewire-0.3.so.0" ]]; then
  echo "AppImage is missing the PipeWire fallback library" >&2
  exit 1
fi
if [[ -e "$ROOT/usr/lib/libpipewire-0.3.so.0" || -d "$ROOT/usr/lib/pipewire-0.3" || -d "$ROOT/usr/lib/spa-0.2" ]]; then
  echo "PipeWire must live in usr/lib/pipewire-fallback, not usr/lib" >&2
  exit 1
fi
if ! grep -q 'pipewire-fallback' "$ROOT/AppRun"; then
  echo "AppRun does not use the PipeWire fallback directory" >&2
  exit 1
fi
if grep -q 'SPA_PLUGIN_DIR="$HERE/usr/lib/spa-0.2"' "$ROOT/AppRun"; then
  echo "AppRun still forces the bundled SPA plugins" >&2
  exit 1
fi
if ! grep -q '/tmp/.mount_' "$ROOT/AppRun"; then
  echo "AppRun does not strip leftover AppImage mount paths" >&2
  exit 1
fi
if ! grep -q 'unset SPA_PLUGIN_DIR PIPEWIRE_MODULE_DIR' "$ROOT/AppRun"; then
  echo "AppRun does not clear PipeWire plugin paths when the host already has PipeWire" >&2
  exit 1
fi
WEBKIT="$ROOT/usr/lib/webkit-fallback"
if [[ ! -e "$WEBKIT/libwebkit2gtk-4.1.so.0" ]]; then
  echo "AppImage is missing the WebKitGTK fallback library" >&2
  exit 1
fi
if [[ ! -x "$WEBKIT/webkit2gtk-4.1/WebKitWebProcess" || ! -x "$WEBKIT/webkit2gtk-4.1/WebKitNetworkProcess" ]]; then
  echo "AppImage is missing WebKitGTK helper processes" >&2
  exit 1
fi
if ! grep -q 'webkit-fallback' "$ROOT/AppRun"; then
  echo "AppRun does not use the WebKitGTK fallback directory" >&2
  exit 1
fi
if ! grep -q 'WEBKIT_EXEC_PATH' "$ROOT/AppRun"; then
  echo "AppRun does not set WEBKIT_EXEC_PATH for the bundled web dock engine" >&2
  exit 1
fi
GST="$ROOT/usr/lib/gstreamer-1.0"
if [[ ! -e "$GST/libgstautodetect.so" || ! -e "$GST/libgstpulseaudio.so" || ! -e "$GST/libgstpipewire.so" ]]; then
  echo "AppImage is missing the GStreamer audio plugins WebKit needs" >&2
  exit 1
fi
shopt -s nullglob
HOST_SHADOW=("$ROOT/usr/lib"/libglib-2.0.so* "$ROOT/usr/lib"/libgobject-2.0.so* "$ROOT/usr/lib"/libgio-2.0.so* "$ROOT/usr/lib"/libgmodule-2.0.so* "$ROOT/usr/lib"/libgstreamer-1.0.so* "$GST"/libglib-2.0.so* "$GST"/libgobject-2.0.so* "$GST"/libgio-2.0.so* "$GST"/libgmodule-2.0.so* "$GST"/libgstreamer-1.0.so*)
shopt -u nullglob
if ((${#HOST_SHADOW[@]})); then
  echo "AppImage must not bundle glib, gobject, gio, gmodule, or the GStreamer core:" >&2
  printf '%s\n' "${HOST_SHADOW[@]}" >&2
  exit 1
fi
if grep -q 'GST_PLUGIN_SYSTEM_PATH=' "$ROOT/AppRun"; then
  echo "AppRun must leave the host GStreamer system plugin path in place" >&2
  exit 1
fi
if grep -q 'export GST_PLUGIN_SCANNER="$HERE/usr/lib/gstreamer-1.0/helpers/gst-plugin-scanner"' "$ROOT/AppRun" && ! grep -q 'host_gst_scanner' "$ROOT/AppRun"; then
  echo "AppRun must not force the bundled GStreamer plugin scanner over the host scanner" >&2
  exit 1
fi
if [[ ! -e "$GST/libgstmpg123.so" || ! -e "$GST/libgstwavparse.so" || ! -e "$GST/libgstogg.so" ]]; then
  echo "AppImage is missing GStreamer decoders for browser audio" >&2
  exit 1
fi
if [[ ! -e "$ROOT/usr/lib/libobst_webkit_preload.so" ]]; then
  echo "AppImage is missing the Browser Source audio identity library" >&2
  exit 1
fi
if ! grep -q 'libobst_webkit_preload.so' "$ROOT/AppRun"; then
  echo "AppRun does not load the Browser Source audio identity library" >&2
  exit 1
fi
if ! grep -q 'GST_PLUGIN_PATH=' "$ROOT/AppRun"; then
  echo "AppRun does not set GST_PLUGIN_PATH for bundled browser audio" >&2
  exit 1
fi
base_lib() {
  case "$1" in
    libc.so.*|libm.so.*|libdl.so.*|libpthread.so.*|librt.so.*|ld-linux*.so.*) return 0 ;;
    *) return 1 ;;
  esac
}
while IFS= read -r so; do
  while IFS= read -r need; do
    if base_lib "$need"; then
      continue
    fi
    if [[ -e "$FALLBACK/$need" || -e "$ROOT/usr/lib/$need" ]] || find "$FALLBACK" -name "$need" -print -quit | grep -q .; then
      continue
    fi
    echo "PipeWire fallback library $so needs $need, which is not in the AppImage" >&2
    exit 1
  done < <(readelf -d "$so" | awk '/NEEDED/ { gsub(/[\[\]]/, "", $NF); print $NF }')
done < <(find "$FALLBACK" -type f \( -name '*.so' -o -name '*.so.*' \))
echo "AppImage contains the selfie multiclass model, the whisper tiny.en voice model, a portable CPU build, and no session or credential files."
