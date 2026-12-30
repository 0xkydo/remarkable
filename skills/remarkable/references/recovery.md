# Recovery and evidence

What each state means, what an agent may say about it, and what to try next.

## Evidence ladder

| level | what was observed | may an agent say… |
| --- | --- | --- |
| `local` | a document UUID and bytes exist on this machine | "queued locally" |
| `uploading` / `uploaded` / `publishing` / `published` | the journal moved past a network step | "uploading" |
| `cloud-visible` | a fresh root read reaches the document and its PDF hash | "in the cloud" |
| `waiting-for-device` | `cloud-visible` plus a wait was requested | "waiting for the tablet" |
| `tablet-sync-observed` | the transport surfaced a tablet-authored `SyncComplete` | "the tablet reported a sync" (not "the tablet has the PDF") |
| `device-verified` | a device-side probe answered | "verified on the tablet" — the only case with `strictDeviceProof: true` |
| `error` | the journal parked with a code | quote `error.code` and `error.message` |
| `stale` (item) | the document vanished from the cloud tree | "no longer reachable in the cloud" |

`tablet-sync-observed` is not proof of the PDF: tablets fetch PDFs lazily, so the file may still be a
placeholder. Say exactly what the level says.

## Exit codes and what they mean for control flow

- `0` — done.
- `1` — failure; read `code` and `error.details`, fix what is fixable, then retry once with the *same*
  `--idempotency-key` so a replay cannot mint a second document.
- `2` — pending; the operation is healthy but the wait target was not reached. Poll `ops` or wait longer.
  Scripts that treat `2` as failure will retry unnecessarily and confuse people.
- `3` — usage; the flag or preset is wrong (the CLI lists valid presets in the message).
- `4` — authentication required; only a person (or an env token) can fix it.

## Failures with a specific fix

| `code` | meaning | next step |
| --- | --- | --- |
| `AUTH_REQUIRED` | `http` mode without a usable token | pair with `auth login --code`, or export `REMARKABLE_DEVICE_TOKEN`; `auth status` shows the source |
| `BROWSER_MISSING` | no Chromium for HTML conversion (`details.needsBrowserInstall: true`) | `browser install --json`, then retry; PDFs need no browser |
| `BROWSER_INSTALL_FAILED` | the download failed (usually offline) | `browser.error.retryable: true`; retry when online |
| `CONVERTER_FAILED` + `details.code: NO_SELECTABLE_TEXT` | image-only page, nothing uploaded | `--reader`, another `--page`, or send the source PDF |
| `CONVERTER_FAILED` + `details.code: CONVERSION_EMPTY` | the page produced no page area | check the URL/file, `--wait-for-selector`, or `--allow-http-errors` for an error page |
| `CONVERTER_FAILED` + `details.code: HTTP_ERROR` | the page answered 4xx/5xx | ask whether the error page should be printed (`--allow-http-errors`) |
| `FOLDER_NOT_FOUND` | the folder name/id does not exist | `list --json`, use `library.folders[].name` or `.id` (`details.folders` lists names) |
| `ROOT_COMMIT_EXHAUSTED` / `ROOT_READBACK_MISSING` | the cloud root moved during the commit | `verify <opId>`; retry with the same idempotency key; do not delete and resend |
| `UNSUPPORTED_SCHEMA` | the remote schema is newer than this build | read-only until the client is updated; report it |
| `SECRETS_UNAVAILABLE` | keychain locked or missing | `auth status` says why; `REMARKABLE_DEVICE_TOKEN` works for one session |
| `TRANSPORT_ERROR` (retryable) | network blip | retry once, then report with the message |

## Credentials

- `auth status` exposes `deviceTokenConfigured`, `deviceTokenSource` and `secrets.{backend,available}`; the
  value is never printed. `auth login --print-token` is the one explicit exception.
- A person revokes access with `auth forget` (deletes the Keychain items) and, on reMarkable's side, by
  removing the device from their account. An agent should not print tokens into logs, tickets or reports.
- `REMARKABLE_KEYCHAIN_SERVICE` isolates test entries; the default service is `app.kydo.remarkable`.

## Isolating state

Every command takes `--home <dir>`. Give demo or test runs their own home, and they cannot touch a person's
library, keychain-backed session or browser cache (`--home` also moves `browsers/`). `REMARKABLE_CONVERTER=trivial`
skips the browser for a deterministic smoke test of everything except real rendering.

## What not to do

- Do not build cloud payloads, index files or document UUIDs by hand; the engine owns the protocol.
- Do not re-send a failed operation as a new document before checking `verify` — the first attempt may have
  landed.
- Do not claim device proof from `tablet-sync-observed`, and do not call exit `2` a failure.
