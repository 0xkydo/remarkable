#!/usr/bin/env bash
# CLI JSON surface with exit-code assertions. No credentials, no network.
set -euo pipefail
cd "$(dirname "$0")/.."
CLI=(node packages/cli/dist/main.js)
HOME_DIR="$(mktemp -d)"
trap 'rm -rf "$HOME_DIR"' EXIT
export REMARKABLE_FIXTURE_DEVICE_AUTOSYNC=0

fail() { echo "FAIL: $*" >&2; exit 1; }

"${CLI[@]}" fixture seed --demo --json --home "$HOME_DIR" >/dev/null
"${CLI[@]}" sync --json --home "$HOME_DIR" >/dev/null

COUNT=$("${CLI[@]}" list --json --home "$HOME_DIR" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).counts.shown))')
[ "$COUNT" = "8" ] || fail "expected 8 rows, got $COUNT"

WARM=$("${CLI[@]}" sync --json --home "$HOME_DIR" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).outcome.requests))')
[ "$WARM" = "1" ] || fail "warm reconcile used $WARM requests, expected 1"

cat > "$HOME_DIR/article.html" <<'HTML'
<html><head><title>Smoke article</title></head><body><p>Converted locally and sent through the same pipeline.</p></body></html>
HTML

"${CLI[@]}" send "$HOME_DIR/article.html" --folder Papers --wait cloud --json --home "$HOME_DIR" > "$HOME_DIR/send.json" || fail "send exited $?"
LEVEL=$(node -e "console.log(require('$HOME_DIR/send.json').op.level)")
[ "$LEVEL" = "cloud-visible" ] || fail "send level was $LEVEL"

# A document we sent is already in the local cache by definition.
DOC=$(node -e "console.log(require('$HOME_DIR/send.json').docId)")
"${CLI[@]}" open "$DOC" --json --home "$HOME_DIR" > "$HOME_DIR/open.json"
node -e "process.exit(require('$HOME_DIR/open.json').pdf.cached ? 0 : 1)" || fail "a locally sent PDF should be cached"

# A cloud-only document must fetch its PDF exactly once.
CLOUD_DOC=$("${CLI[@]}" list --json --home "$HOME_DIR" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=JSON.parse(s).library.items.find(i=>i.kind==="pdf"&&i.pdf.cached===false&&!i.origin.startsWith("local"));console.log(l?l.id:"")})')
[ -n "$CLOUD_DOC" ] || fail "no cloud-only PDF found to test lazy fetch"
"${CLI[@]}" open "$CLOUD_DOC" --json --home "$HOME_DIR" > "$HOME_DIR/open.json"
node -e "process.exit(require('$HOME_DIR/open.json').pdf.cached ? 1 : 0)" || fail "first open of a cloud PDF should be a fetch"
"${CLI[@]}" open "$CLOUD_DOC" --json --home "$HOME_DIR" > "$HOME_DIR/open2.json"
node -e "process.exit(require('$HOME_DIR/open2.json').pdf.cached ? 0 : 1)" || fail "second open should be a cache hit"

set +e
"${CLI[@]}" send "$HOME_DIR/article.html" --wait device --timeout 300 --json --home "$HOME_DIR" > "$HOME_DIR/pending.json"
PENDING_EXIT=$?
"${CLI[@]}" nonsense-command --home "$HOME_DIR" >/dev/null 2>&1
USAGE_EXIT=$?
set -e
[ "$PENDING_EXIT" = "2" ] || fail "pending send exited $PENDING_EXIT, expected 2"
[ "$USAGE_EXIT" = "3" ] || fail "bad command exited $USAGE_EXIT, expected 3"

echo "smoke ok: list=8, warm requests=1, send=cloud-visible, open fetch→cache, pending exit=2, usage exit=3"
