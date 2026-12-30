# Setup and packaging

## Requirements

- Node ≥ 22.5 (built-in `node:sqlite`; developed on Node 26).
- pnpm 12 (`corepack enable`).
- macOS 13+ for the shell; Xcode command line tools; Rust stable ≥ 1.77 for Tauri.
- Chromium for HTML → PDF, installed into the Playwright cache: `pnpm exec playwright install chromium`
  (~130 MB, once per machine). PDF sending needs no browser.
- No reMarkable account is needed for the fixture demo.

## Install and build

```bash
corepack enable
pnpm install
pnpm build              # protocol → engine → cli
pnpm --filter @remarkable/app build
pnpm typecheck
pnpm test
```

`pnpm test` runs the protocol, engine and CLI suites including CAS conflicts, lost responses, crash/replay,
stale/unknown metadata and the HTTP adapter against a local server. It stays browser-free and fast: the
engine suite swaps in `TrivialHtmlConverter` unless a test asks for the real one.

Slow suites are opt-in:

```bash
pnpm --filter @remarkable/engine test:integration   # real Chromium, fake cloud over HTTP, ~7 s
pnpm --filter @remarkable/convert test              # converter unit tests, ~1 s
pnpm --filter @remarkable/convert test:corpus       # 19 fixture conversions + PDFium raster check, ~40 s
```

The corpus suite uses Python only to rasterize finished PDFs (`packages/convert/tools/verify_renders.py`,
`pypdfium2` + Pillow + numpy) so a render that looks fine can be checked for blank or clipped pages. It is
verification tooling: nothing in the product imports Python. `brew install python3 && python3 -m venv .venv
&& .venv/bin/pip install -r packages/convert/tools/requirements.txt` reproduces it, or set
`HTML2PDF_PYTHON` to any interpreter that can import `pypdfium2, PIL, numpy`.

## The macOS shell

```bash
pnpm --filter @remarkable/desktop build     # release .app bundle
# debug build:
cd apps/desktop && pnpm debug && ./src-tauri/target/debug/remarkable-desktop
```

What the shell does at launch:

1. Picks a free loopback port.
2. Finds Node (`REMARKABLE_NODE`, common install paths, `~/.nvm/versions/node/*`, `~/.capy/work/toolchain`).
3. Spawns `engine.mjs serve --port <p> --home <app data>/data` from
   `Contents/Resources/engine/engine.mjs` (a single-file esbuild bundle of the CLI). The bundle keeps
   Playwright, pdf-lib, pdfjs-dist and `@remarkable/convert` external and ships them as plain JS under
   `Contents/Resources/engine/node_modules`, so conversion works with no `node_modules` install; Chromium
   itself is not bundled and comes from the user's Playwright cache.
4. Waits for `/api/health`, injects the engine URL into the WebView, opens the window.
5. Kills the child on exit. Engine output goes to `~/Library/Logs/app.kydo.remarkable/engine.log`.

`scripts/build-desktop-assets.mjs` produces both the WebView bundle and the engine bundle, so the shell
never needs a dev server.

### Sidecar packaging options (decision pending)

| option | trade-off |
| --- | --- |
| system Node (today) | zero bundling, but a release build requires the user to have Node |
| Node SEA / `postject` single binary | true standalone app, ~90 MB, extra build step |
| `bun build --compile` | smaller, but changes the runtime under the engine |
| bundle a `node` binary in `Resources/engine/node` | simple, per-architecture, needs a licence/NOTICE entry |

`engine_entry()`/`find_node()` already prefer a bundled (`Resources/engine/node`) binary if present, so
one of the last two options can be adopted without touching the shell's flow.

### Headless CLI

`node packages/cli/dist/main.js <command>` is the same engine, no server, no daemon. Startup is
~50–80 ms warm; see [benchmark.md](benchmark.md). A published binary can be produced by bundling
`packages/cli/src/main.ts` with esbuild and wrapping it in a SEA.

## Data locations

| what | where |
| --- | --- |
| engine state (SQLite) | `<home>/state/remarkable.db` |
| blob cache | `<home>/blobs/<ab>/<sha256>` |
| demo cloud | `<home>/demo-cloud` |
| converted HTML PDFs | `<home>/blobs/<ab>/<sha256>`, kind `converted` — the preview and the uploaded document are the same bytes |
| conversion previews | `<home>/state/remarkable.db` (`previews`) points at those blobs; `/api/previews/<id>/pdf` serves them |
| app-shell data | `~/Library/Application Support/app.kydo.remarkable/data` |

## Keychain (documented, not wired)

The intended implementation, for the next slice:

```text
SecItemAdd(kSecClassGenericPassword,
  kSecAttrService = "remarkable",
  kSecAttrAccount = "<deviceId>",
  kSecValueData   = <device token>,
  kSecAttrAccessible = kSecAttrAccessibleWhenUnlockedThisDeviceOnly)
```

The shell reads it at launch, exports `REMARKABLE_DEVICE_TOKEN` to the engine child, and never writes the
token to disk. `remarkable auth login --code <code>` performs pairing; `--print-token` exists only for the
transitional env-var path. Recovery: a rejected device token (401/403 on pairing) means re-pair; a rejected
user token is refreshed silently.

## Account mode

```bash
export REMARKABLE_MODE=http
export REMARKABLE_DEVICE_TOKEN=<paired device token>
export REMARKABLE_ACCOUNT=<label>          # partitions the local cache per account
node packages/cli/dist/main.js sync        # reads only; writes on `send`
```

Conversion behaviour is configuration too: `REMARKABLE_CONVERSION_CONCURRENCY` (default 2),
`REMARKABLE_CONVERSION_TIMEOUT_MS` (default 45000), `REMARKABLE_CONVERSION_PAGE` (default `rm-2`) and
`REMARKABLE_CONVERTER=trivial` to skip the browser entirely. Hostnames, token TTL, poll interval,
concurrency and commit attempts are all overridable
(`REMARKABLE_SYNC_HOST`, `REMARKABLE_TOKEN_TTL_SECONDS`, `REMARKABLE_POLL_INTERVAL_MS`,
`REMARKABLE_COLD_CONCURRENCY`, `REMARKABLE_COMMIT_ATTEMPTS`). Nothing has been validated against a live
account yet — that is the next thread's job.

## HTML → PDF

The converter is vendored in `packages/convert` (MIT, see its `PROVENANCE.md`) and driven through the
engine, never from a front end:

```bash
node packages/cli/dist/main.js convert https://example.org/article --out /tmp/a.pdf --page rm-2
node packages/cli/dist/main.js convert notes.html --out /tmp/b.pdf --page a4 --margin-mm 15 --reader
node packages/cli/dist/main.js send --url https://example.org/article --folder Papers --wait cloud --json
```

Page presets are the reMarkable panel geometry the app sends to: `rm-2` (157.71×210.36 mm, the 1404×1872
panel at 226 dpi, the default) and `rm-paper-pro` (179.78×239.68 mm, the 1620×2160 panel at 229 dpi), plus
`a4` (210×297 mm) and `letter` (215.9×279.4 mm) for people who want to print what they send. One CSS pixel of
source text stays a predictable physical size, so `rm-2` output is not rescaled by the tablet. One Chromium process is
shared process-wide, conversions queue at two at a time, and the browser closes with the engine.

Production notes:

- `chromium-headless-shell` is enough (`pnpm exec playwright install chromium-headless-shell`, or
  `--with-deps` on Linux CI); the converter only needs headless printing, not a windowed Chromium.
- Conversion is visually deterministic, not byte deterministic — text, page count, links and pixels match
  across runs, PDF bytes do not. Nothing may assume a stable converted hash.
- Warnings are part of the contract: `HORIZONTAL_OVERFLOW`, `CLIPPED_CONTENT`, `TEXT_LOSS`,
  `BLANK_PAGE`, `IMAGE_FAILED`, `IFRAME`, `MATH_ERROR`, `STICKY_HEADER` and others are stored with the
  document and shown before sending. `NO_SELECTABLE_TEXT` (and an empty PDF) is a hard failure: no
  document is created, so a blank page never reaches the cloud.
