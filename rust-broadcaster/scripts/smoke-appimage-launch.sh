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
glib="$(LD_LIBRARY_PATH="$ROOT/usr/lib" ldd "$ROOT/usr/bin/obst-studio" | awk '/libglib-2.0\.so/ { print $3 }')"
gst="$(LD_LIBRARY_PATH="$ROOT/usr/lib" ldd "$ROOT/usr/bin/obst-studio" | awk '/libgstreamer-1.0\.so/ { print $3 }')"
case "$glib" in
  "$ROOT"/*)
    echo "AppImage launch resolved bundled glib: $glib" >&2
    exit 1
    ;;
esac
case "$gst" in
  "$ROOT"/*)
    echo "AppImage launch resolved bundled GStreamer core: $gst" >&2
    exit 1
    ;;
esac
if [[ -z "$glib" || -z "$gst" ]]; then
  echo "AppImage launch could not resolve host glib or GStreamer" >&2
  exit 1
fi
LOG="$TMP/launch.log"
set +e
GST_DEBUG=2 APPIMAGE_EXTRACT_AND_RUN=1 timeout 25 xvfb-run -a "$IMAGE" --version >"$LOG" 2>&1
STATUS=$?
set -e
if grep -E 'symbol lookup error|undefined symbol' "$LOG"; then
  echo "AppImage launch hit a symbol error" >&2
  cat "$LOG" >&2
  exit 1
fi
if [[ "$STATUS" -ne 0 ]]; then
  echo "AppImage --version failed with exit $STATUS" >&2
  cat "$LOG" >&2
  exit 1
fi
if ! grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' "$LOG"; then
  echo "AppImage --version did not print a version" >&2
  cat "$LOG" >&2
  exit 1
fi
inspect_plugin() {
  local feature="$1"
  local out="$TMP/$feature.txt"
  set +e
  GST_DEBUG=2 \
    LD_LIBRARY_PATH="$ROOT/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    GST_PLUGIN_PATH="$ROOT/usr/lib/gstreamer-1.0${GST_PLUGIN_PATH:+:$GST_PLUGIN_PATH}" \
    timeout 20 gst-inspect-1.0 "$feature" >"$out" 2>"$TMP/$feature.err"
  local inspect_status=$?
  set -e
  if grep -E 'symbol lookup error|undefined symbol' "$out" "$TMP/$feature.err"; then
    echo "gst-inspect $feature hit a symbol error" >&2
    cat "$TMP/$feature.err" >&2
    exit 1
  fi
  if [[ "$inspect_status" -ne 0 ]]; then
    echo "gst-inspect $feature failed" >&2
    cat "$out" "$TMP/$feature.err" >&2
    exit 1
  fi
  if ! grep -q "$feature" "$out"; then
    echo "gst-inspect $feature did not resolve" >&2
    cat "$out" >&2
    exit 1
  fi
  echo "resolved $feature"
  grep -E 'Filename|Plugin Details' "$out" | head -4
}
if ! command -v gst-inspect-1.0 >/dev/null; then
  echo "gst-inspect-1.0 is required for the AppImage launch smoke test" >&2
  exit 1
fi
inspect_plugin autodetect
inspect_plugin pulsesink
inspect_plugin pipewiresink
echo "AppImage launch smoke passed with host glib $glib and host GStreamer $gst"
