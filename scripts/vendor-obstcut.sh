#!/usr/bin/env bash
# Rebuild the vendored OBSTcut static bundle from the pinned commit.
# Railway uses the Dockerfile, which copies vendor/obstcut and does not run this script
# (no pnpm on the image). Run it only when the pin changes, then commit the output.
#
#   scripts/vendor-obstcut.sh web       # OPENREEL_BASE_PATH=/editor/  -> vendor/obstcut/web
#   scripts/vendor-obstcut.sh desktop   # OPENREEL_DESKTOP=1 base ./   -> vendor/obstcut/desktop
set -euo pipefail

MODE="${1:-web}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PIN_FILE="$ROOT/vendor/obstcut/PINNED_SHA"
PIN="$(tr -d '[:space:]' < "$PIN_FILE")"
REPO="https://github.com/MattDank3eyes/openreel-video.git"
if [[ ! "$PIN" =~ ^[0-9a-f]{40}$ ]]; then
  echo "vendor/obstcut/PINNED_SHA must be a 40-character commit" >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
git clone --filter=blob:none --no-checkout "$REPO" "$WORK/src"
git -C "$WORK/src" fetch --depth 1 origin "$PIN"
git -C "$WORK/src" checkout --detach "$PIN"
test "$(git -C "$WORK/src" rev-parse HEAD)" = "$PIN"

corepack prepare pnpm@11.7.0 --activate
( cd "$WORK/src" && pnpm install --frozen-lockfile --filter @obstcut/editor... )
node "$WORK/src/apps/obstcut/scripts/fetch-whisper.mjs"
( cd "$WORK/src/apps/obstcut" && pnpm exec tsc --noEmit )

build_one() {
  local kind="$1" out="$2"
  rm -rf "$out"
  mkdir -p "$(dirname "$out")"
  if [[ "$kind" == "web" ]]; then
    ( cd "$WORK/src/apps/obstcut" && OPENREEL_BASE_PATH=/editor/ pnpm exec vite build --outDir "$out" --emptyOutDir )
  else
    ( cd "$WORK/src/apps/obstcut" && OPENREEL_DESKTOP=1 pnpm exec vite build --outDir "$out" --emptyOutDir )
  fi
  test -f "$out/index.html"
  test -f "$out/LICENSE"
  test -f "$out/THIRD_PARTY_NOTICES"
  test -f "$out/ffmpeg/ffmpeg-core.js"
  test -f "$out/ffmpeg/ffmpeg-core.wasm"
}

case "$MODE" in
  web) build_one web "$ROOT/vendor/obstcut/web" ;;
  desktop) build_one desktop "$ROOT/vendor/obstcut/desktop" ;;
  both)
    build_one web "$ROOT/vendor/obstcut/web"
    build_one desktop "$ROOT/vendor/obstcut/desktop"
    ;;
  *) echo "usage: $0 web|desktop|both" >&2; exit 1 ;;
esac

echo "vendored OBSTcut $PIN ($MODE)"
