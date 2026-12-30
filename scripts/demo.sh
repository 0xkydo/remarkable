#!/usr/bin/env bash
# Fixture demo: seed a library, start the local engine, start the UI.
set -euo pipefail
cd "$(dirname "$0")/.."
HOME_DIR="${REMARKABLE_HOME:-/tmp/remarkable-demo}"
PORT="${REMARKABLE_PORT:-7767}"

node packages/cli/dist/main.js fixture seed --demo --home "$HOME_DIR"
node packages/cli/dist/main.js sync --home "$HOME_DIR"

node packages/cli/dist/main.js serve --port "$PORT" --home "$HOME_DIR" &
ENGINE_PID=$!
trap 'kill $ENGINE_PID 2>/dev/null || true' EXIT

echo "engine: http://127.0.0.1:$PORT  (ctrl-c to stop)"
echo "app:    run 'pnpm --filter @remarkable/app dev' and open http://127.0.0.1:5273"
wait $ENGINE_PID
