# Recipes

Every flow below uses only documented commands and `--json`. `R` stands for the skill wrapper
(`skills/remarkable/scripts/remarkable`); set `R=remarkable` if the CLI is on `PATH`.

## 1. Offline demo, no account

```bash
H=$(mktemp -d)
R fixture seed --demo --home "$H" --json             # 5 papers, 3 folders, generation 1
R sync --home "$H" --json                            # one root GET, no change
R list --home "$H" --json --no-sync                  # folders + items, cached
```

`sync` is what fills the cache, so it comes before any `--folder <name>`; the `list` in step 1 of the skill
does the same thing when the cache is empty.

Use this to prove an integration without credentials or a device.

## 2. Send a PDF and wait for the cloud

```bash
R send ./paper.pdf --folder Papers --title "Quarterly review" \
  --wait cloud --timeout 30000 --json --home "$H"
```

Read `op.opId`, `op.docId`, `op.level`. `level: "cloud-visible"` means the cloud root now reaches the
document; `evidence.strictDeviceProof` stays `false` unless a device probe proved otherwise.

## 3. Convert a URL, look, then send

```bash
R convert https://example.org/article --out /tmp/article.pdf --page rm-2 --json --home "$H"
# warnings[] and provenance are in that JSON; nothing was uploaded yet
R send /tmp/article.pdf --folder Papers --wait cloud --json --home "$H"
```

Sending the PDF (not the URL) is what lets a person see the exact bytes first. `send --preview` does both
in one call when nobody is looking.

## 4. Send HTML directly

```bash
R send https://example.org/article --folder Papers --wait cloud --json --home "$H"
R send ./local.html --folder Papers --wait cloud --json --home "$H"
R send --html "<h1>Note</h1><p>Pasted HTML</p>" --title "Note" --wait cloud --json --home "$H"
```

`--page a4` when the content is wide or math-heavy; `rm-2` (the default) matches the tablet panel so text
keeps its size. `--reader` reflows the page and drops navigation chrome.

## 5. Verify, and read the evidence honestly

```bash
OP=$(R send ./paper.pdf --wait cloud --json --home "$H" | jq -r .op.opId)
R verify "$OP" --json --home "$H"
R ops --json --home "$H"
```

`verify` re-reads the cloud. Quote `op.level` and `op.evidence.detail`; never upgrade
`tablet-sync-observed` into "the tablet has the PDF" — tablets fetch lazily and only a device probe sets
`strictDeviceProof`.

## 6. Fixture tablet, for a full demo

```bash
R device sync --json --home "$H"        # the simulated tablet mirrors the tree
R device open <docId> --json --home "$H" # and opens one document
R ops --json --home "$H"                 # levels move to tablet-sync-observed
```

## 7. Pending is not failure

```bash
R send ./paper.pdf --wait device --timeout 400 --json --home "$H"; echo "exit $?"
# exit 2, code PENDING, pending: true, op.level: waiting-for-device
```

Re-run with a longer timeout, or poll `ops` until `level` changes. Scripts must treat `2` as "keep
waiting", not as an error.

## 8. Missing browser

```bash
R browser status --json --home "$H"      # phase: missing
R send https://example.org/article --json --home "$H"   # exit 1, BROWSER_MISSING
R browser install --json --home "$H"     # one time, ~130 MB
R send https://example.org/article --json --home "$H"   # now works
```

## 9. A page that cannot be read

```bash
printf '<html><head><title>Scan</title></head><body><img src="scan.png"></body></html>' > scan.html
R send scan.html --json --home "$H"
# exit 1, code CONVERTER_FAILED, error.details.code NO_SELECTABLE_TEXT
R ops --json --home "$H"                 # no new operation: nothing was uploaded
```

Tell the person the page is image-only and offer `--reader`, a different `--page`, or their original PDF.

## 10. Unpaired HTTP mode

```bash
REMARKABLE_MODE=http R status --json --home "$H"   # starts; catalog.lastError mentions AUTH_REQUIRED
R sync --mode http --json --home "$H"              # code STALE, error mentions AUTH_REQUIRED
R auth status --mode http --json --home "$H"       # deviceTokenSource: none
```

Pairing (`auth login --code`) is a person's step; the token lands in the Keychain and never in stdout.
