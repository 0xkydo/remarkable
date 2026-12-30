# Architecture

## One engine, three front ends

The engine is a headless Node process. It owns the SQLite store, the blob cache, the transport, the
catalogue reconcile and the upload state machine. Nothing protocol-shaped lives in the UI or the CLI.

- **CLI** (`packages/cli`) constructs an engine in-process. It is the agent-facing contract: stable
  arguments, JSON envelopes, distinct exit codes.
- **Local API** (`packages/engine/src/server.ts`) exposes the same engine over plain HTTP on
  `127.0.0.1`. The React app speaks only this.
- **macOS shell** (`apps/desktop`) is Tauri 2 using the system WebView. On launch it picks a free
  loopback port, spawns the engine bundle with `serve --port … --home …`, waits for `/api/health`,
  injects `window.__REMARKABLE_ENGINE__ = { url }` into the WebView, and kills the child on exit. There
  is no global daemon, launch agent, or watcher: closing the window closes the engine.

Browser development mode is first-class: `pnpm --filter @remarkable/app dev` plus
`remarkable serve` gives the identical app against the identical engine.

```
UI (React)  ──fetch──►  /api/*  ──►  Engine ──►  Catalog ──►  CloudTransport
CLI         ──calls──►                    └────►  SendService ──► CloudTransport
```

## Storage

`~/.remarkable` (or `--home`) holds:

- `state/remarkable.db` — SQLite in WAL mode. Account-scoped tables:
  `root_state` (current and previous good root), `roots` (immutable snapshots with raw payloads),
  `items` (catalogue rows plus the raw metadata/content JSON and an `unknown_json` bucket),
  `ops` + `op_uploads` (the durable upload journal), `blobs` (cache index), `events` (evidence log),
  `device_events` (tablet-authored signals).
- `blobs/aa/<sha256>` — content-addressed bytes, written to a temp file and renamed. PDFs, item
  indexes, metadata and root indexes all live here; a PDF is keyed by its own hash.
- `demo-cloud/` — the deterministic fake cloud used in fixture mode.

## Reconcile

1. `GET /sync/v4/root` → `{hash, generation, schemaVersion}` (v3 fallback in the HTTP adapter).
2. If the hash equals the cached root, stop. **One request, no blob reads.**
3. Otherwise fetch `root.docSchema`, verify its hash, parse it tolerantly, and diff records by document
   UUID and item hash. Unchanged items are never refetched.
4. For changed items: item index → `.metadata` / `.content`. Unknown JSON keys and unparsable index
   lines are preserved rather than dropped, because the wire format has changed before.
5. Commit the snapshot, demote the previous root to `previous_hash`, delete rows the root no longer
   reaches, and mark uploads whose document vanished as **stale**.
6. On any failure the previous tree stays served and `root_state.last_error` marks the catalogue stale.

Cold metadata reads are bounded (`coldConcurrency`, default 4) rather than inheriting rmapi's 20.

## Upload state machine

The journal stage is persisted before each network action:

| stage | durable evidence |
| --- | --- |
| `plan` | document UUID, PDF bytes in the cache, child blob hashes, canonical item index hash |
| `blobs` | one `op_uploads` row per accepted child blob (`rm-filename` + `x-goog-hash` on HTTP) |
| `root` | new root index uploaded, then `PUT /sync/v3/root` with the observed generation |
| `verify` | fresh root read reaches the item, PDF hash is present |
| `done` | `cloud-visible`, then `waiting-for-device` only when someone waits |

Conflict handling is the whole point of the design: on 409/412 the engine re-reads the root and
re-applies its **upsert by UUID** (no new document, no new identity). On a lost response it reads the
root back, and if its own item hash is already reachable it treats the commit as landed. Exhausted
retries park the operation with `ROOT_COMMIT_EXHAUSTED` and `retryable = 1`, so `send --wait` exits
`2` (pending) rather than pretending success or failure.

## States and evidence

`local`, `uploading`, `uploaded`, `publishing`, `published`, `cloud-visible`, `waiting-for-device`,
`tablet-sync-observed`, `device-verified`, `error`, `stale`.

Every item carries a `SyncEvidence` object: level, label, a sentence describing what was observed, a
timestamp, the source (`local-store`, `blob-put`, `root-put`, `root-read`, `device-event`,
`device-probe`) and `strictDeviceProof`. Only `device-verified` sets that last flag, and only a
device-side probe can produce it. A root read, a broadcast, or a `SyncComplete` frame never can.

## Transports

`CloudTransport` is eight methods: `readRoot`, `readBlob`, `writeBlob`, `commitRoot`, optional
`missingBlobs`, an optional `device` observer, `stats`, `close`.

- `FixtureCloud` — deterministic on-disk fake cloud with generation CAS, hash-verified blobs, broadcast
  events, fault injection (conflicts, lost responses, transient 404/503, stale generation reads) and a
  simulated tablet that mirrors the tree, fetches PDFs lazily and reports `SyncComplete`.
- `HttpTransport` — sync-v4 root with v3 fallback, sync-v3 blob read/write with `rm-filename` and
  `x-goog-hash: crc32c=…`, `PUT /sync/v3/root` with 409/412 → `RootConflictError`, `check-files`,
  bearer auth through `DeviceUserTokenProvider` (single-flight refresh, 401 retry once).

Because both satisfy the same interface, the catalogue and upload tests run unchanged over HTTP against
a local server that speaks the documented shape (`packages/engine/test/fake-http-cloud.ts`).

## Why not Electron

The heavy part is the engine, which must exist for the CLI anyway. The shell only needs a WebView, and
Tauri gives that with a 10 MB bundle and the system engine. If WebView performance ever became the
bottleneck, the same React app and local API would move to Electron without touching the engine.
