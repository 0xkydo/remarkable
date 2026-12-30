# Working in this repository

## Commands

```bash
pnpm install
pnpm build            # protocol → engine → cli (tsc)
pnpm typecheck        # all packages, no emit
pnpm test             # protocol + engine + cli (vitest); fast, browser-free
pnpm --filter @remarkable/cli test:integration   # documented skill flow, real Chromium
bash scripts/smoke.sh  # CLI JSON surface with exit-code assertions
bash scripts/smoke-html.sh # HTML conversion + warnings + hard failure
bash scripts/demo.sh  # fixture library + engine + app dev server
bash scripts/smoke.sh # CLI JSON surface with exit-code assertions
bash scripts/bench.sh # launch-to-usable-list benchmark
node scripts/screenshot.mjs <out-dir> <scratch-home>   # real render of the running app
pnpm --filter @remarkable/desktop build                # macOS bundle (needs Rust)
```

## Invariants

- One engine drives the CLI, the local API and the app. Never reimplement sync in a front end.
- `local`, `cloud-visible`, `waiting-for-device`, `tablet-sync-observed` and `device-verified` are
  separate claims. Only a device-side probe sets `strictDeviceProof`.
- The transport interface is the only place protocol specifics live. Anything the fake cloud cannot
  express is a shortcut the live adapter would not satisfy.
- Reads are tolerant, writes fail closed. Preserve unknown fields; never drop an item because a blob did
  not parse.
- Stages are journalled before each network action, and replay must not mint a second document UUID.
- PDFs are cached by their own blob hash, never by document hash.
- Hostnames, TTLs, poll intervals and concurrency are configuration.
- Keep `node_modules`, `dist`, `target` and fixture clouds out of git.

## Tests to keep honest

- `warm reconcile = one root GET` (catalog test)
- `CAS conflict, stale generation read, lost commit response` (send tests)
- `crash replay without a second identity` (send test)
- `unknown schema readable, writes blocked` (catalog + send tests)
- `engine over HTTP against a local fake server` (http test)
- CLI exit codes: 0 success, 2 pending, 3 usage, 4 auth
