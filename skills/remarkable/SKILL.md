---
name: remarkable
description: Reads, converts and sends papers to a reMarkable tablet through the local REMARKABLE engine (CLI, JSON, no account in fixture mode). Use when asked to list or send a reMarkable document, convert a URL/HTML/PDF, check whether a paper reached the tablet, or automate any of that from an agent.
---

# remarkable

One engine does everything: a local SQLite library, a fake cloud for offline work, a PDF journal, an
HTML → PDF converter and a loopback API. This skill drives the CLI; never re-implement sync, generate
document UUIDs or hand-build cloud payloads.

## 0. Find the executable

In this repository, run the skill's own wrapper — it needs no PATH changes:

```bash
skills/remarkable/scripts/remarkable version --json
```

Resolution order inside the wrapper: `$REMARKABLE_CLI` → `remarkable` on `PATH` → the checkout the skill
lives in (`<repo>/packages/cli/dist/main.js`, after `pnpm build`). Outside the repository, use the skill's
installer (see `INSTALL.md`) and then `$REMARKABLE_CLI` or a PATH install
(`pnpm --filter @remarkable/cli link --global`). If the CLI is missing, the wrapper says so; build with
`pnpm install && pnpm build` rather than hunting for another client.

Always pass `--json` and parse stdout. Human text is for people.

## 1. Preflight (always)

```bash
remarkable status --json                       # mode, library, ops, browser, conversion
remarkable contract --json                     # this build's commands, codes, exit codes
remarkable list --json --no-sync               # cached library, no network
remarkable auth status --json                  # credential source, never the token
remarkable browser status --json               # Chromium availability for HTML
```

- `mode: fixture` means a deterministic fake cloud: no account, no token, safe to write to. It is the
  default and the only mode this skill assumes.
- `mode: http` needs a device token; `auth status` reports `deviceTokenSource` (`env` or `keychain`) and
  never the value. Pairing is a person's job: `remarkable auth login --code <code>`, then
  `remarkable auth forget` revokes.
- Stop if `status.browser.phase` is not `ready` **and** you need HTML; `remarkable browser install
  --json` downloads it once (about 130 MB). PDFs never need it.

Exit codes: `0` success, `1` failure, `2` **pending** (the wait target was not reached — not an error),
`3` usage, `4` auth required. Treat `2` as "still moving": poll `ops` or re-run with a longer `--timeout`.

## 2. Read the library

```bash
remarkable list --json --no-sync                                    # everything cached
remarkable list --json --no-sync --folder Papers                   # one folder, by name or id
remarkable list --json --no-sync --all                             # include hidden/trash
remarkable sync --json                                             # reconcile with the transport
```

Parse `library.folders[].{id,name}` and `library.items[].{id,name,kind,parent,pages,hidden,sync.level}`.
`folder` in the response echoes the resolved `{id,name,count}` filter, so a later send can reuse the id.
`sync.level` is evidence, not a promise: only `device-verified` with `evidence.strictDeviceProof: true`
means the tablet proved it holds the file.

## 3. Send a PDF

```bash
remarkable send paper.pdf --folder Papers --title "Chosen title" --wait cloud --json
```

A fresh `--home` has an empty cache, and folder names are resolved from it: run `sync` (or `list` without
`--no-sync`) once before the first send, or pass the folder id from `list`.

Read `op.opId` (operation), `op.docId` (document UUID, stable across replays) and `op.folderName`. An
existing PDF is uploaded as-is; `--wait local` just journals it, `--wait cloud` waits for
`cloud-visible`, `--wait device` waits for `tablet-sync-observed` and can legitimately end in exit `2`.

## 4. Convert HTML, then decide

```bash
remarkable convert https://example.org/article --out /tmp/article.pdf --page rm-2 --json
remarkable send https://example.org/article --folder Papers --wait cloud --json
remarkable send notes.html --folder Papers --wait cloud --json
remarkable send --html "<h1>Pasted</h1><p>…</p>" --title "Pasted" --wait cloud --json
```

`--page` is `rm-2` (tablet page, default), `rm-paper-pro`, `a4` or `letter`; `--margin-mm`, `--reader`,
`--allow-http-errors` and `--wait-for-selector` exist for awkward pages. Both commands return a
`warnings[]` array — see section 5 — and `provenance` with the resolved settings and timings.
`convert` writes a PDF and sends nothing; use it when a person should look first.

## 5. Read the warnings honestly

Every warning has a `code`, `severity` and `message`. Two codes are hard failures — `NO_SELECTABLE_TEXT`
and `CONVERSION_EMPTY`: the CLI exits `1`, no operation is created and nothing is uploaded, because the
tablet would show a picture it cannot search or annotate.

Everything else is a decision. Report it with its impact, never as a bare count:

- **text** (`TEXT_LOSS`, `CLIPPED_CONTENT`, `LOW_TEXT`, `FONT_FAILED`, `MATH_ERROR`, `MATH_COLLAPSED`,
  `FONT_PENDING`) — the words may be wrong or missing.
- **layout** (`HORIZONTAL_OVERFLOW`, `STICKY_HEADER`, `BLANK_PAGE`, `SPARSE_PAGE`, `TALL_BLOCK`,
  `IMAGE_FAILED`) — it prints, but not like the web page.
- **minor** (`IFRAME`, `OUTLINE_MISSING`, `SETTLE_TIMEOUT`, `SELECTOR_MISSING`, `INSPECT_UNAVAILABLE`,
  `METADATA_FAILED`, `REQUEST_BLOCKED`) — a skipped detail.

Say "2 warnings: a clipped table and a skipped iframe" rather than "2 warnings". A clean conversion has
`warnings: []` — do not claim more than the array shows.

## 6. Verify what happened

```bash
remarkable ops --json                     # recent operations with level, evidence, error
remarkable verify <opId> --json           # re-reads the cloud and reports the strongest evidence it can prove
```

`verify` shows `op.level`, `op.evidence.{label,detail,source,strictDeviceProof}` and the open item. Quote
the level, not a stronger word: `cloud-visible` means the cloud holds it, `tablet-sync-observed` means the
tablet reported a sync (it fetches PDFs lazily), `device-verified` is the only device proof.

## 7. Recover

| symptom | what to do |
| --- | --- |
| exit `2`, `code: "PENDING"` | not an error: re-run with `--timeout <ms>`, or poll `ops` until `level` changes |
| `code: "AUTH_REQUIRED"` (exit 4) | in `http` mode: pair (`auth login --code …`) or set `REMARKABLE_DEVICE_TOKEN`; in fixture mode nothing is needed |
| `code: "BROWSER_MISSING"`, `details.needsBrowserInstall: true` | `remarkable browser install --json`, then retry the same command |
| `code: "CONVERTER_FAILED"` with `details.code: "NO_SELECTABLE_TEXT"` | the page is image-only; try `--reader`, a different `--page`, or send the original PDF |
| `code: "ROOT_COMMIT_EXHAUSTED"`, `retryable: true` | transient conflict: `remarkable verify <opId>`, then `remarkable send … --idempotency-key <same>` or wait and retry |
| `code: "FOLDER_NOT_FOUND"` | fold with `list --json`; `details.folders` lists the names that exist |
| stale library (`status.catalog.stale: true`) | `remarkable sync --json`; the previous tree is still served |

## References

- `references/cli-contract.md` — every command, flag, JSON field and error code this skill relies on.
- `references/recipes.md` — copy-pasteable flows, including the offline fixture demo.
- `references/recovery.md` — evidence states, pending semantics and what to tell a person.
- `scripts/remarkable` — the wrapper described in section 0.
