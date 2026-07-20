#!/bin/bash
# VaultZone — double-clickable launcher for Mac. No terminal typing needed.
cd "$(dirname "$0")"
echo ""
echo "  === VAULTZONE v7.12 ==="
echo ""
if ! command -v node >/dev/null 2>&1; then
  echo "  Node.js is not installed."
  echo "  Download the LTS installer from https://nodejs.org/ , run it,"
  echo "  then double-click this file again."
  echo ""
  read -p "  Press Return to close."
  exit 1
fi
echo "  Node $(node -v) found."
if [ ! -d node_modules ]; then
  echo "  Installing (one-time)..."
  npm install --silent
fi
echo "  Starting... your browser will open at http://localhost:3000"
echo "  Leave this window OPEN while playing. Close it to stop the game."
echo ""
( sleep 1.5 && open "http://localhost:3000" ) &
node server/index.js
