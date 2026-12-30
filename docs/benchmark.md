# Launch-to-usable-list baseline

This is our own baseline, not the 10× comparison against the official app (that needs the user's Mac,
account and corpus, and comes later).

## Method

`remarkable bench --items 3000 --runs 7`:

1. Seeds a fake cloud with 3,000 catalogue entries (2,925 documents + 75 folders; 6 documents carry PDF
   bytes, so the fixture stays small) — deterministic seed, ~0.5 s.
2. **Cold:** for each run, a fresh data directory, then spawn
   `node packages/cli/dist/main.js list --json --home <fresh> --fixture <cloud>` and measure wall time
   from `spawn` to a fully parsed JSON list on stdout. The empty store forces a full reconcile.
3. **Warm:** populate one data directory once, then spawn `list --json --no-sync` — the cache-only path
   the app uses for first paint.
4. **Warm + root check:** same warm directory, `list --json --reconcile` — exactly one root GET before
   the list is printed (asserted: `requestCount == 1` on every run).
5. **Open paper:** `open <doc> --json` in a fresh store (one blob GET) and in the warm store (cache hit).
6. Reports p50/p95/min/max over the runs.

Every figure is a real process start (Node boot included), a real SQLite open, a real HTTP-free fixture
transport, and a real JSON serialisation of the list — no in-process microbenchmark inflation.

## Results (Mac Studio 1, macOS 27.2.1 arm64, Node v26.15.1, 36 cores)

| series | n | p50 | p95 | min |
| --- | --- | --- | --- | --- |
| cold launch → list (full 3,000-entry reconcile) | 7 | **325 ms** | 328 ms | 308 ms |
| warm launch → list (cache only, no network) | 7 | **75 ms** | 77 ms | 75 ms |
| warm launch → list after one root GET | 7 | **85 ms** | 86 ms | 84 ms |
| cold open paper (one blob GET) | 7 | 50 ms | 51 ms | 50 ms |
| warm open paper (cache hit) | 7 | 48 ms | 50 ms | 48 ms |

Cold reconcile costs 9,001 blob reads for 3,000 entries (root + 3,000 item indexes + 3,000 metadata +
3,000 content) at concurrency 4; the request counter is part of the JSON output.

The warm figure is dominated by Node process start (~50 ms); the catalogue query itself is ~5 ms. Inside
the app the engine is already running, so the equivalent number is the UI's first-list paint, which the
app displays in its own corner chip (`first list 0.0Xs · N titles`) — with the engine up, the Playwright
run on this machine renders 8 titles in ~90 ms.

## Reproduce

```bash
pnpm build
bash scripts/bench.sh          # writes bench.json next to the numbers
```

The JSON also records the corpus shape, Node version, platform and CPU count so numbers stay comparable
across machines.

## What this does not measure

- The official app (no access yet), so no 10× ratio is claimed.
- Real network latency, reMarkable rate limiting, or a real corpus distribution.
- Scroll/search responsiveness under a 3,000-row viewport (the list is virtualised; this is a separate
  measurement in the next phase).
