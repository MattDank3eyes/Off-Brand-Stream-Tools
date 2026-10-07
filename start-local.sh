#!/usr/bin/env bash
# Off-Brand Stream Tools local mode (Linux/macOS): single user, no login, 127.0.0.1 only.
# Installs dependencies on first run, starts the server and opens the dashboard in your browser.
#   ./start-local.sh            (PORT=3001 ./start-local.sh to use another port)
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-3000}"
URL="http://127.0.0.1:${PORT}/"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20 or newer is required: https://nodejs.org/" >&2; exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Node.js 20 or newer is required (found $(node -v)): https://nodejs.org/" >&2; exit 1
fi

if [ ! -d node_modules/better-sqlite3 ] || [ ! -d node_modules/ws ]; then
  echo "Installing dependencies (first run)..."
  if [ "$NODE_MAJOR" -lt 22 ]; then
    echo "Note: on Node $NODE_MAJOR the SQLite module is compiled from source (needs python3, make and a C++ compiler)." >&2
    echo "      Node 22 LTS or newer downloads a prebuilt binary instead." >&2
  fi
  if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund --loglevel=error; else npm install --omit=dev --no-audit --no-fund --loglevel=error; fi || {
    echo "npm install failed. Easiest fix: install Node.js 22 LTS or newer from https://nodejs.org/ and run this again." >&2; exit 1; }
fi

open_browser() {
  for _ in $(seq 1 50); do
    if node -e "require('http').get('${URL}health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))" 2>/dev/null; then
      echo "Opening ${URL}"
      if command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL" >/dev/null 2>&1 || true
      elif command -v open >/dev/null 2>&1; then open "$URL" || true
      else echo "Open ${URL} in your browser."; fi
      return
    fi
    sleep 0.2
  done
  echo "Server did not answer on ${URL} yet - open it manually." >&2
}

open_browser &
export PORT
exec node server.js --local
