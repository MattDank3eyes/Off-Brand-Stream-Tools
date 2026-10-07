#!/bin/sh
# Container entrypoint (under tini). Platform volumes (Railway, some Docker setups) are mounted root-owned, so the
# non-root app user could not write the DB/media. Started as root: hand DATA_DIR to "node", then drop to "node".
# Started as non-root (docker run --user ...): just run the app.
set -e
if [ "$(id -u)" = "0" ]; then
  d="${DATA_DIR:-/data}"
  mkdir -p "$d"
  # only touch what isn't already node-owned (fast on later starts)
  find "$d" ! -user node -exec chown node:node {} + 2>/dev/null || true
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
