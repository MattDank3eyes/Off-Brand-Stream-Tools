#!/usr/bin/env bash
# Confirm a built AppImage carries the selfie model and no user session files.
set -euo pipefail
IMAGE="${1:?AppImage path}"
if [[ ! -f "$IMAGE" ]]; then
  echo "AppImage not found: $IMAGE" >&2
  exit 1
fi
# The extract step changes directory, so a relative AppImage path must be resolved first.
IMAGE="$(cd "$(dirname "$IMAGE")" && pwd)/$(basename "$IMAGE")"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
(
  cd "$TMP"
  "$IMAGE" --appimage-extract >/dev/null
)
ROOT="$TMP/squashfs-root"
MODEL="$ROOT/usr/share/obst-studio/models/selfie_segmentation_landscape.onnx"
if [[ ! -f "$MODEL" ]]; then
  echo "AppImage is missing usr/share/obst-studio/models/selfie_segmentation_landscape.onnx" >&2
  exit 1
fi
if [[ ! -s "$MODEL" ]]; then
  echo "AppImage selfie model is empty" >&2
  exit 1
fi
if [[ ! -x "$ROOT/usr/bin/ffmpeg" ]]; then
  echo "AppImage is missing usr/bin/ffmpeg" >&2
  exit 1
fi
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
# Names only. Do not print file contents.
mapfile -t BAD < <(find "$ROOT" \( \
  -iname 'account-session.json' -o \
  -iname 'stream-keys.json' -o \
  -iname 'app-secret' -o \
  -iname 'app-secret.enc' -o \
  -iname 'Cookies' -o \
  -iname 'Cookies-journal' -o \
  -iname '*.enc' -o \
  -iname 'login.log' \
\) -print)
if ((${#BAD[@]})); then
  echo "AppImage contains session or credential files:" >&2
  printf '%s\n' "${BAD[@]}" >&2
  exit 1
fi
echo "AppImage contains the selfie model and no session or credential files."
