#!/usr/bin/env bash
# Launch-to-usable-list benchmark over a generated 3,000-entry corpus.
set -euo pipefail
cd "$(dirname "$0")/.."
ITEMS="${1:-3000}"
RUNS="${2:-7}"
node packages/cli/dist/main.js bench --items "$ITEMS" --runs "$RUNS" "$@"
