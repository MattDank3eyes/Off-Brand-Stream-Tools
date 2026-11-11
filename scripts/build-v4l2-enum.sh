#!/bin/sh
# Build the V4L2 enumerator that ships inside the Linux AppImage.
# It uses the kernel headers already on the machine. It does not install a driver.
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
mkdir -p "$root/desktop/broadcast/bin"
gcc -O2 -Wall -Wextra -o "$root/desktop/broadcast/bin/v4l2-enum" "$root/desktop/broadcast/v4l2-enum.c"
echo "built $root/desktop/broadcast/bin/v4l2-enum"
