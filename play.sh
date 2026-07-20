#!/bin/bash
# VaultZone v7.57 — one-shot launcher (installs deps, starts server, opens browser)
cd "$(dirname "$0")"

echo ""
echo "  ╔══════════════════════════════════╗"
echo "  ║   VAULTZONE  v7.57  LAUNCHER      ║"
echo "  ╚══════════════════════════════════╝"
echo ""

if ! command -v node &> /dev/null; then
  echo "  ✗ Node.js not found → install the LTS from https://nodejs.org/"
  exit 1
fi
echo "  ✓ Node.js $(node -v)"

if [ ! -d "node_modules" ]; then
  echo "  · Installing dependencies (one-time)..."
  npm install --silent || { echo "  ✗ npm install failed."; exit 1; }
  echo "  ✓ Installed."
fi

echo ""
echo "  · Open your browser to:  http://localhost:3000"
echo "  · Press Ctrl-C to stop."
echo ""

# auto-open browser: mac (open), linux (xdg-open), windows git-bash (start)
URL="http://localhost:3000"
if command -v open      &> /dev/null; then (sleep 1.2 && open "$URL") &
elif command -v xdg-open &> /dev/null; then (sleep 1.2 && xdg-open "$URL") &
elif command -v start    &> /dev/null; then (sleep 1.2 && start "$URL") &
fi

node server/index.js
