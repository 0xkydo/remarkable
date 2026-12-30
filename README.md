# REMARKABLE

A fast local reader, sender and sync engine for a reMarkable account — Mac app, CLI, and one shared
engine. The list is a list. Papers open from a local cache. Uploads progress through states that each
have evidence behind them.

This repository is the **first vertical slice**: the catalogue, the reading path, the upload state
machine, the CLI, and the macOS shell, all driven by one headless engine over a transport interface.
It runs end to end today against a deterministic fake cloud, and the live HTTP adapter is implemented
behind the same interface.

```
┌────────────┐   HTTP (loopback)   ┌──────────────────────────────┐   CloudTransport   ┌───────────────┐
│ macOS shell│ ──────────────────► │ engine: catalog + send state │ ─────────────────► │ fake cloud    │
│ (Tauri 2)  │                     │ SQLite journal + blob cache  │                    │ or live HTTP  │
└────────────┘                     └──────────────────────────────┘                    └───────────────┘
       ▲                                     ▲
       │ same API                            │ same engine
┌────────────┐                               │
│  React app │                               │
└────────────┘                        ┌──────────────┐
                                      │   CLI (JSON) │
                                      └──────────────┘
```

## Try it (no reMarkable account needed)

```bash
corepack enable && pnpm install
pnpm build
# HTML -> PDF needs a browser: the app downloads its own on first use,
# and development can reuse one with `pnpm exec playwright install chromium-headless-shell`

# 1. a demo library in a scratch data dir (3 folders, 5 papers with real PDFs)
node packages/cli/dist/main.js fixture seed --demo --home /tmp/remarkable-demo

# 2. the CLI
node packages/cli/dist/main.js list   --home /tmp/remarkable-demo
node packages/cli/dist/main.js sync   --home /tmp/remarkable-demo          # one root GET, no change
node packages/cli/dist/main.js send ./paper.pdf --folder Papers --wait cloud --json --home /tmp/remarkable-demo

# 2b. HTML -> PDF, the same way the app does it: convert, look at the warnings, then send the exact bytes
node packages/cli/dist/main.js convert https://example.org/article --out /tmp/article.pdf --page rm-2
node packages/cli/dist/main.js send /tmp/article.pdf --folder Papers --wait cloud --json --home /tmp/remarkable-demo
node packages/cli/dist/main.js open "Reading papers at the speed of the filesystem" --home /tmp/remarkable-demo
node packages/cli/dist/main.js bench --items 3000 --runs 7                 # launch-to-list baseline

# 3. the app (browser): engine + Vite
node packages/cli/dist/main.js serve --port 7767 --home /tmp/remarkable-demo &
pnpm --filter @remarkable/app dev        # http://127.0.0.1:5273

# 4. the macOS app
pnpm --filter @remarkable/desktop build  # debug/release bundle in apps/desktop/src-tauri/target
```

`scripts/demo.sh` does steps 1–3 in one go, `scripts/smoke.sh` runs the CLI JSON surface with exit-code
checks, `scripts/smoke-html.sh` covers the HTML path (conversion warnings, `NO_SELECTABLE_TEXT` refusal),
and `scripts/bench.sh` reproduces the numbers in [docs/benchmark.md](docs/benchmark.md).
`scripts/screenshot.mjs` starts the engine and the built UI and captures real renders of the running app.

## What works

- **Catalogue:** folders, dense list, metadata, search, a reader pane. Served from SQLite before any
  network call; a warm no-change reconcile is exactly one root GET.
- **Reading:** PDF.js renders from the content-addressed cache. PDFs are fetched lazily on first open
  and cached by their **PDF hash**, so annotation or metadata churn never re-downloads them.
- **HTML → PDF:** a URL, local file or pasted HTML is converted by a vendored Playwright/Chromium
  converter into a page-sized PDF (`rm-2` panel default, `rm-paper-pro`/`a4`/`letter` selectable), with the
  resolved settings, source, timings and warnings stored on the document. Clipped content, missing
  images, iframes, broken math and silently lost text are reported instead of swallowed.
- **Sending:** a PDF (or a previewed HTML page, byte for byte) becomes a local document first, then walks `local → uploading → uploaded → publishing → published → cloud-visible → waiting-for-device
  → tablet-sync-observed → device-verified` with a durable journal at every step.
- **Reliability primitives:** tolerant index/metadata parsing, canonical schema-4 serialisation, hash
  verification, generation-CAS root commit with read-back/rebase, idempotent replay without a new UUID.
- **CLI:** `status`, `list`, `send`, `convert`, `open`, `sync`, `ops`, `verify`, `auth`, `browser`, `device`,
  `fixture`, `bench`, `serve` with stable JSON envelopes and distinct exit codes (pending is not success).
- **macOS shell:** Tauri 2 + system WebView, spawns the engine on a free loopback port, no daemon.
- **Agents:** a versioned skill in `skills/remarkable/` teaches Capy, Codex and Antigravity the same safe
  flow over `--json`; `remarkable contract --json` publishes the exact surface. See [docs/agents.md](docs/agents.md).

## What is *not* proven yet

- No reMarkable account, token, tablet or real corpus was touched. Everything labelled fixture is fake.
- The live HTTP adapter is tested against a local server that speaks the documented shape, not against
  reMarkable production.
- "On device" is only ever claimed from a device-side probe. In fixture mode that probe is a simulated
  tablet; on a real account it needs the device observation work listed in the handoff.
- HTML conversion is visually deterministic, not byte deterministic: two runs of the same page give the
  same text, page count, links and pixels, but not the same PDF bytes. Cache and dedupe by content, not
  by expected hash.
- Conversion needs a Chromium build from the user's Playwright cache (`pnpm exec playwright install
  chromium`); the desktop bundle ships the JS packages, not the browser. See [docs/setup.md](docs/setup.md).
- The device token lives in the macOS Keychain (interface + implementation, env override for CI); it has
  not been exercised against a real reMarkable account yet.

## Repository map

| path | what |
| --- | --- |
| `packages/protocol` | index codec, root pointer, metadata tolerance, notifications, PDF fixtures |
| `packages/engine` | store, blob cache, catalogue reconcile, upload state machine, HTML conversion queue, transports, HTTP API |
| `packages/convert` | vendored Playwright HTML → PDF converter: page presets, diagnostics, warnings, corpus |
| `packages/cli` | `remarkable` CLI, JSON envelopes, switchable exit codes, benchmark |
| `packages/app` | React + Vite UI (works in a browser and inside the Tauri WebView) |
| `apps/desktop` | Tauri 2 shell and the single-file engine bundle it spawns |
| `skills/remarkable` | portable agent skill (Capy, Codex, Antigravity) over the CLI's JSON contract |
| `docs/` | architecture, protocol notes, security, setup, benchmark, [agents](docs/agents.md) |
| `scripts/` | demo, smoke, benchmark, screenshot, desktop assets, icon |

macOS arm64 is the only packaged platform today (the CLI is JavaScript and runs anywhere Node ≥ 22.5 does);
universal and notarized releases are future work. MIT licensed. Protocol knowledge was cross-checked against MIT-licensed clients; no AGPL code is
vendored. See [NOTICE](NOTICE) and [docs/security.md](docs/security.md).
