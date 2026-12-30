#!/usr/bin/env bash
# HTML → PDF → cloud smoke with the real Playwright converter. Needs Chromium:
#   pnpm --filter @remarkable/convert exec playwright install chromium
set -euo pipefail
cd "$(dirname "$0")/.."
CLI=(node packages/cli/dist/main.js)
HOME_DIR="$(mktemp -d)"
trap 'rm -rf "$HOME_DIR"' EXIT
export REMARKABLE_FIXTURE_DEVICE_AUTOSYNC=0

fail() { echo "FAIL: $*" >&2; exit 1; }

"${CLI[@]}" fixture seed --demo --json --home "$HOME_DIR" >/dev/null
"${CLI[@]}" sync --json --home "$HOME_DIR" >/dev/null

# 1. convert (no upload) with the default device-native page box
"${CLI[@]}" convert fixtures/sample/article.html --out "$HOME_DIR/preview.pdf" --json --home "$HOME_DIR" > "$HOME_DIR/convert.json"
node -e "
const out = require('$HOME_DIR/convert.json');
if (out.provenance.settings.page.preset !== 'rm-2') throw new Error('expected rm-2 default, got ' + out.provenance.settings.page.preset);
if (!(out.pages >= 1)) throw new Error('no pages');
if (!Array.isArray(out.warnings)) throw new Error('no warnings array');
" || fail "convert JSON shape"

# 2. a defect fixture must report warnings but still send
"${CLI[@]}" send packages/convert/fixtures/broken.html --folder Papers --wait cloud --json --home "$HOME_DIR" > "$HOME_DIR/broken.json"
node -e "
const out = require('$HOME_DIR/broken.json');
if (!out.ok) throw new Error('send failed: ' + out.code);
if (out.op.level !== 'cloud-visible') throw new Error('level ' + out.op.level);
const codes = (out.warnings || []).map((w) => w.code);
for (const required of ['HORIZONTAL_OVERFLOW', 'CLIPPED_CONTENT', 'IMAGE_FAILED']) {
  if (!codes.includes(required)) throw new Error('missing warning ' + required + ' in ' + codes.join(','));
}
if (!out.op.conversion || out.op.conversion.settings.page.preset !== 'rm-2') throw new Error('provenance not persisted');
" || fail "warning propagation"

# 3. a page with no selectable text must not upload anything
printf '<html><head><title>Empty</title></head><body>&nbsp;</body></html>' > "$HOME_DIR/empty.html"
set +e
"${CLI[@]}" send "$HOME_DIR/empty.html" --wait cloud --json --home "$HOME_DIR" > "$HOME_DIR/empty.json" 2>/dev/null
EMPTY_EXIT=$?
set -e
[ "$EMPTY_EXIT" = "1" ] || fail "image-only page exited $EMPTY_EXIT, expected 1"
node -e "
const out = require('$HOME_DIR/empty.json');
if (out.code !== 'CONVERTER_FAILED') throw new Error('code ' + out.code);
if (!JSON.stringify(out).includes('NO_SELECTABLE_TEXT')) throw new Error('missing NO_SELECTABLE_TEXT');
" || fail "hard failure reporting"
OPS=$(node -e "console.log(require('$HOME_DIR/broken.json') && 1)")
echo "smoke-html ok: rm-2 default, warnings propagated (${OPS} op), NO_SELECTABLE_TEXT blocked with exit 1"
