# Agents: the portable skill

`skills/remarkable/` is a self-contained, versioned agent skill. It is the canonical portable artifact: one
`SKILL.md`, one CLI contract, one wrapper script. Capy, Codex and Antigravity all read the same folder — the
installers only place it where each agent looks, so nothing diverges.

```
skills/remarkable/
  SKILL.md                 the flow an agent follows: preflight → read → send → convert → verify → recover
  INSTALL.md               per-agent discovery paths and how to install
  install.sh               links/copies this folder into a chosen discovery path
  scripts/remarkable       resolves the CLI ($REMARKABLE_CLI → PATH → this checkout) and runs it
  references/
    cli-contract.md        schemaVersion 1: envelope, commands, fields, exit codes, error codes
    recipes.md             copy-pasteable flows, offline demo, pending, missing browser, unreadable page
    recovery.md            evidence ladder, failure → fix table, credentials, isolation
```

## Use it

```bash
pnpm install && pnpm build
skills/remarkable/install.sh --target repo     # Capy, Codex and Antigravity all read <repo>/.agents/skills
skills/remarkable/install.sh --target codex    # ~/.agents/skills (personal, also read by Antigravity)
skills/remarkable/install.sh --target antigravity   # ~/.gemini/config/skills
```

Then ask an agent in plain words ("send this PDF to my reMarkable Papers folder") or name the skill
explicitly (`$remarkable` in Capy and Codex, `/remarkable` in Antigravity). Without any install, an agent in
this repository can run `skills/remarkable/scripts/remarkable <command> --json`.

The wrapper needs no PATH changes: it finds the CLI at `$REMARKABLE_CLI`, then `remarkable` on `PATH`, then
`<repo>/packages/cli/dist/main.js`. For a real PATH install, `pnpm --filter @remarkable/cli link --global`.
`./bin/remarkable` is the zero-install equivalent inside a checkout.

## What it guarantees

- **One engine.** Every action is a CLI call into the same engine the app uses; the skill never builds cloud
  payloads or invents document UUIDs.
- **A stable JSON surface.** `--json` everywhere, `schemaVersion: 1`, `{ok, code, …}` on success,
  `{ok: false, code, error: {message, retryable, details}}` on failure, and exit codes `0/1/2/3/4` where `2`
  is pending rather than failure. `remarkable contract --json` prints the same surface from the binary, and `GET /api/contract` serves it over the
local API (`packages/engine/src/contract.ts` is the single definition).
- **Honest evidence.** `cloud-visible`, `tablet-sync-observed` and `device-verified` are different claims;
  only a device-side probe sets `evidence.strictDeviceProof`.
- **Honest warnings.** Hard failures (`NO_SELECTABLE_TEXT`, `CONVERSION_EMPTY`) create no operation; every
  other warning travels with the document, grouped by whether it can change the text, the layout, or is a
  skipped detail.
- **No credentials on screen.** `auth status` reports the backend and the token's source; the value only
  appears with an explicit `auth login --print-token`. `auth forget` deletes the keychain items, and the
  device can also be removed from the reMarkable account.

## Verified

`packages/cli/test/skill-contract.test.ts` runs the documented commands in isolated `--home` dirs and asserts
the envelope, the folder filter, operation/document identity, pending exit `2`, `FOLDER_NOT_FOUND`, usage exit
`3`, the unpaired-account path and that a fixture-only run touches neither keychain nor browser.
`packages/cli/test/skill.integration.test.ts` drives the real converter end to end over a local fixture server:
convert → warnings, send → operation with provenance, verify → same document UUID, image-only page → exit `1`
with `NO_SELECTABLE_TEXT` and no operation.

## Requirements

- Node ≥ 22.5 and a completed `pnpm build`. macOS arm64 is the only packaged platform today; the CLI is
  JavaScript and runs anywhere Node does.
- HTML conversion needs Chromium: the app downloads its own on first use (`remarkable browser install`), or a
  Playwright cache can satisfy it. PDF-only automation never needs a browser.
- Fixture mode needs no account. Real accounts pair once (`remarkable auth login --code <code>`) and the token
  lives in the macOS Keychain.
