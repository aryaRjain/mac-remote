#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-3000}"

TS_CLI=""
if command -v tailscale >/dev/null 2>&1; then
  TS_CLI="tailscale"
elif [[ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]]; then
  TS_CLI="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
fi

echo "=== MacRemote via Tailscale (private HTTPS) ==="
echo "Binding server locally to HOST=127.0.0.1 PORT=${PORT}"

if [[ -n "$TS_CLI" ]]; then
  echo ""
  echo "Using Tailscale CLI: ${TS_CLI}"
  echo "Enabling Tailscale Serve (HTTPS proxy to localhost:${PORT})..."
  echo "Command: ${TS_CLI} serve --bg http://127.0.0.1:${PORT}"
  echo "(Note: Only devices inside your tailnet can reach this URL — never public internet.)"
  echo ""
  if "$TS_CLI" serve --bg "http://127.0.0.1:${PORT}"; then
    echo "Tailscale Serve active! Run '${TS_CLI} serve status' to copy your https://*.ts.net URL."
  else
    echo "Could not configure tailscale serve automatically. Run it manually if needed:"
    echo "  ${TS_CLI} serve --bg http://127.0.0.1:${PORT}"
  fi
else
  echo "Tailscale CLI not found. Install Tailscale on Mac & phone, then run:"
  echo "  /Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg http://127.0.0.1:${PORT}"
fi

echo ""
export HOST="127.0.0.1"
export PORT="${PORT}"
node scripts/build-helper.js
exec node server.js
