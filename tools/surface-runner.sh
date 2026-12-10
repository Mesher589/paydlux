#!/bin/bash
# launchd entry point for the Paydlux public surfaces.
# launchd has no user PATH, so we resolve node/npx from stable locations,
# newest hermes-bundled node first (dirs are versioned; glob sorts newest last).
set -euo pipefail
NODE=""
for c in /opt/homebrew/opt/node/bin/node "$HOME"/.hermes/tools/node-*/bin/node /usr/local/bin/node /opt/homebrew/bin/node; do
  if [ -x "$c" ]; then NODE="$c"; fi
done
[ -n "$NODE" ] || { echo "no node found" >&2; exit 1; }
NPX_DIR="$(dirname "$NODE")"
[ -x "$NPX_DIR/npx" ] || { echo "no npx next to $NODE" >&2; exit 1; }
export PATH="$NPX_DIR:/usr/bin:/bin:/usr/sbin:/sbin"
cd /users/project1
exec "$NPX_DIR/npx" tsx stellar/cli.ts "$@"
