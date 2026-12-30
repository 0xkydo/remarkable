# Setup and packaging

## Requirements

- Node ≥ 22.5 (built-in `node:sqlite`; developed on Node 26).
- pnpm 12 (`corepack enable`).
- macOS 13+ for the shell; Xcode command line tools; Rust stable ≥ 1.77 for Tauri.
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

`pnpm test` runs the protocol, engine and CLI suites (65 tests) including CAS conflicts, lost responses,
crash/replay, stale/unknown metadata and the HTTP adapter against a local server.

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
   `Contents/Resources/engine/engine.mjs` (a single-file esbuild bundle of the CLI, ~180 KB, no
   `node_modules`).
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
| converted HTML PDFs | `<home>/converted` |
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

Hostnames, token TTL, poll interval, concurrency and commit attempts are all overridable
(`REMARKABLE_SYNC_HOST`, `REMARKABLE_TOKEN_TTL_SECONDS`, `REMARKABLE_POLL_INTERVAL_MS`,
`REMARKABLE_COLD_CONCURRENCY`, `REMARKABLE_COMMIT_ATTEMPTS`). Nothing has been validated against a live
account yet — that is the next thread's job.
