import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Engine,
  EngineError,
  FixtureCloud,
  createEngine,
  isRetryableError,
  levelFromOpState,
  reachedLevel,
  seedDemoLibrary,
  seedFixtureCloud,
  summarise,
  type EngineOptions,
  type LibraryItemView,
  type OpView,
  type SendInput,
  isPagePreset,
  type PagePreset,
} from "@remarkable/engine";
import { registerDevice, forgetCredentials, loadCredentials, persistCredentials, resolveSecretStore } from "@remarkable/engine";
import { flagBool, flagNumber, flagString, parseArgs, type ParsedArgs } from "./args.js";
import { formatList, formatOpsTable, relativeTime } from "./format.js";

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_PENDING = 2;
const EXIT_USAGE = 3;
const EXIT_AUTH = 4;
/** Bumped only for a breaking change to the JSON envelope; additive fields do not bump it. */
const SCHEMA_VERSION = 1;

const HELP = `remarkable — fast local reMarkable paper reader and sender

Usage:
  remarkable status [--json]
  remarkable list [--json] [--folder <name>] [--all] [--no-sync] [--reconcile]
  remarkable send <file.pdf|page.html|https://…> [--folder <name|id>] [--title <t>]
                   [--wait local|cloud|device] [--timeout <ms>] [--json]
                   [--idempotency-key <k>] [--as-html] [--url <u>] [--html <s>]
                   [--page rm-2|a4|letter|rm-paper-pro] [--margin-mm <n>] [--reader]
                   [--no-inspect] [--allow-http-errors] [--wait-for-selector <css>]
                   [--conversion-timeout <ms>] [--preview <out.pdf>] [--root]
  remarkable convert <file.html|https://…> --out <paper.pdf> [--json] [--page …] [--margin-mm <n>] [--reader]
  remarkable open <name|id> [--json]
  remarkable sync [--json] [--force] [--verify] [--wait <ms>]
  remarkable ops [--json] [--limit <n>]
  remarkable verify <opId> [--json]
  remarkable contract [--json]                 (the automation surface: commands, codes, exit codes)
  remarkable browser status [--json]
  remarkable browser install [--json] [--timeout <ms>]
  remarkable auth status [--json]
  remarkable auth login --code <8 chars> [--json] [--print-token] [--no-store]
  remarkable auth forget [--json]
  remarkable device status|sync|open <name|id> [--json]     (fixture transport only)
  remarkable fixture seed [--demo | --items <n> --folders <n>] [--json]
  remarkable bench [--items <n>] [--runs <n>] [--json]
  remarkable serve [--port <n>]

HTML conversion defaults to the device-native rm-2 page box; use --page a4 for wide or math-heavy papers.
Warnings (HORIZONTAL_OVERFLOW, TEXT_LOSS, CLIPPED_CONTENT, BLANK_PAGE, IMAGE_FAILED, MATH_ERROR, IFRAME, …)
are printed and included in JSON; NO_SELECTABLE_TEXT is a hard failure and nothing is uploaded.

Global flags:
  --home <dir>       data directory (default ~/.remarkable, env REMARKABLE_HOME)
  --mode fixture|http   transport (default fixture, env REMARKABLE_MODE)
  --fixture <dir>    fake-cloud directory (default <home>/demo-cloud)
  --json             machine-readable output on stdout

Exit codes:
  0 success   1 failure   2 pending (wait target not reached yet)
  3 usage error   4 authentication required
`;

class CliExit extends Error {
  constructor(readonly code: number, readonly payload?: unknown) {
    super(`exit ${code}`);
  }
}

const wantsJson = (args: ParsedArgs): boolean => flagBool(args, "json");

function engineOptions(args: ParsedArgs, overrides: Partial<EngineOptions> = {}): EngineOptions {
  const home = flagString(args, "home");
  const mode = flagString(args, "mode");
  const fixture = flagString(args, "fixture");
  return {
    ...(home === undefined ? {} : { home }),
    ...(mode === "http" || mode === "fixture" ? { mode: mode as "fixture" | "http" } : {}),
    ...(fixture === undefined ? {} : { fixtureDir: fixture }),
    ...overrides,
  };
}

function emit(args: ParsedArgs, payload: Record<string, unknown>, human: string): void {
  if (wantsJson(args)) {
    process.stdout.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload }, null, 2) + "\n");
  } else {
    process.stdout.write(human + "\n");
  }
}

/**
 * Credentials come from the Keychain unless REMARKABLE_DEVICE_TOKEN overrides it,
 * so a paired app never needs the token in a shell profile. Resolved before the
 * engine exists because the transport needs the token to be built.
 */
async function credentialOverrides(args: ParsedArgs): Promise<Partial<EngineOptions>> {
  // fixture mode needs no credentials, and reading the keychain costs a subprocess:
  // a PDF-only local command must not pay for it
  const mode = flagString(args, "mode") ?? (process.env["REMARKABLE_MODE"] === "http" ? "http" : "fixture");
  if (mode !== "http") return {};
  if (process.env["REMARKABLE_DEVICE_TOKEN"] !== undefined && process.env["REMARKABLE_DEVICE_ID"] !== undefined) return {};
  const resolved = await loadCredentials(resolveSecretStore());
  return {
    ...(resolved.deviceToken === null ? {} : { deviceToken: resolved.deviceToken }),
    ...(resolved.deviceId === null ? {} : { deviceId: resolved.deviceId }),
  };
}

async function withEngine<T>(args: ParsedArgs, fn: (engine: Engine) => Promise<T>, overrides: Partial<EngineOptions> = {}): Promise<T> {
  const engine = createEngine(engineOptions(args, { ...(await credentialOverrides(args)), ...overrides }));
  try {
    await engine.initialise();
    return await fn(engine);
  } finally {
    engine.close();
  }
}

function itemLine(item: LibraryItemView): string {
  return `${item.sync.label} · ${item.name}${item.pages === null ? "" : ` (${item.pages}p)`}${item.pdf.cached ? " · pdf cached" : ""}`;
}

async function commandStatus(args: ParsedArgs): Promise<void> {
  await withEngine(args, async (engine) => {
    const status = engine.status();
    emit(
      args,
      { ok: true, code: "OK", status },
      [
        `mode        ${status.mode}${status.mode === "fixture" ? " (fake cloud, no credentials)" : ""}`,
        `account     ${status.accountId}`,
        `library     ${status.catalog.visible} visible · ${status.catalog.items} cached · generation ${status.catalog.generation}${status.catalog.stale ? " · STALE" : ""}`,
        `synced      ${relativeTime(status.catalog.syncedAt)} (last reconcile made ${status.catalog.requestCount} request${status.catalog.requestCount === 1 ? "" : "s"})`,
        `device      ${status.device.observable ? `${status.device.name ?? status.device.id} · last event ${relativeTime(status.device.lastEventAt)}` : "not observable from this transport"}`,
        `browser     ${status.browser.installed ? `${status.browser.source} (${status.browser.channel})` : status.browser.phase === "installing" ? "downloading" : "not installed — HTML conversion will offer a one-time download"}`,
        `uploads     ${status.ops.pending} pending · ${status.ops.cloudVisible} cloud-visible · ${status.ops.deviceVerified} device-verified · ${status.ops.errors} error`,
        `cache       ${status.home}`,
        status.catalog.lastError === null ? "" : `last error  ${status.catalog.lastError}`,
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
  });
}

async function commandList(args: ParsedArgs): Promise<void> {
  await withEngine(args, async (engine) => {
    const storeEmpty = engine.library().counts.items === 0;
    let refreshed = false;
    if (!flagBool(args, "no-sync") && (storeEmpty || flagBool(args, "reconcile"))) {
      await engine.refresh();
      refreshed = true;
    }
    const listStarted = performance.now();
    const library = engine.library({ includeHidden: flagBool(args, "all") });
    const listMs = performance.now() - listStarted;
    const folder = flagString(args, "folder");
    let items = library.items;
    let folderFilter: { id: string; name: string; count: number } | null = null;
    if (folder !== undefined) {
      const target =
        library.folders.find((candidate) => candidate.id === folder) ??
        library.folders.find((candidate) => candidate.name.toLowerCase() === folder.toLowerCase());
      if (target === undefined) {
        throw new EngineError("FOLDER_NOT_FOUND", `no folder named '${folder}'`, {
          details: { folders: library.folders.map((f) => f.name), folderIds: library.folders.map((f) => f.id) },
        });
      }
      items = items.filter((item) => item.parent === target.id);
      folderFilter = { id: target.id, name: target.name, count: items.length };
    }
    emit(
      args,
      {
        ok: true,
        code: "OK",
        refreshed,
        folder: folderFilter,
        timings: { listMs: Number(listMs.toFixed(2)), processMs: Number(performance.now().toFixed(2)), engineStartMs: engine.startedAt },
        library: { ...library, items },
        counts: { ...library.counts, shown: items.length },
      },
      [
        `${items.length} of ${library.counts.visible} items · generation ${library.generation}${library.stale ? " · STALE" : ""}${refreshed ? " · synced first because the cache was empty" : ""}`,
        formatList(items),
      ].join("\n"),
    );
  });
}

interface ConversionFlags {
  conversion: { page?: PagePreset; marginMm?: number; readerMode?: boolean; inspect?: boolean; allowHttpErrors?: boolean; waitForSelector?: string; timeoutMs?: number };
  pageLabel: string;
}

function conversionFlags(args: ParsedArgs): ConversionFlags {
  const conversion: ConversionFlags["conversion"] = {};
  const page = flagString(args, "page");
  if (page !== undefined) {
    if (!isPagePreset(page)) throw new EngineError("INVALID_INPUT", `unknown page preset '${page}' (rm-2, a4, letter, rm-paper-pro)`);
    conversion.page = page;
  }
  const margin = flagNumber(args, "margin-mm");
  if (margin !== undefined) conversion.marginMm = margin;
  if (flagBool(args, "reader")) conversion.readerMode = true;
  if (flagBool(args, "no-inspect")) conversion.inspect = false;
  if (flagBool(args, "allow-http-errors")) conversion.allowHttpErrors = true;
  const selector = flagString(args, "wait-for-selector");
  if (selector !== undefined) conversion.waitForSelector = selector;
  const conversionTimeout = flagNumber(args, "conversion-timeout");
  if (conversionTimeout !== undefined) conversion.timeoutMs = conversionTimeout;
  return { conversion, pageLabel: conversion.page ?? "rm-2" };
}

function sendTarget(args: ParsedArgs, positional: string | undefined): { input: SendInput; converted: boolean } {
  const url = flagString(args, "url");
  const html = flagString(args, "html");
  const target = positional;
  if (target === undefined && url === undefined && html === undefined) throw new CliExit(EXIT_USAGE);
  const title = flagString(args, "title");
  const folder = flagString(args, "folder");
  const base: SendInput = {
    source: "cli",
    ...(title === undefined ? {} : { title }),
    ...(folder === undefined ? {} : { folder }),
    ...(flagString(args, "idempotency-key") === undefined ? {} : { idempotencyKey: flagString(args, "idempotency-key")! }),
  };
  if (url !== undefined) return { input: { ...base, html: { kind: "url", value: url } }, converted: true };
  if (html !== undefined) return { input: { ...base, html: { kind: "html", value: html } }, converted: true };
  if (/^https?:\/\//.test(target!)) return { input: { ...base, html: { kind: "url", value: target! } }, converted: true };
  if (flagBool(args, "as-html")) return { input: { ...base, html: { kind: "file", value: target! } }, converted: true };
  if (/\.html?$/i.test(target!)) return { input: { ...base, html: { kind: "file", value: target! } }, converted: true };
  return { input: { ...base, filePath: target! }, converted: false };
}

const warningLines = (warnings: readonly { code: string; severity: string; message: string }[]): string[] =>
  warnings.map((warning) => `warning     ${warning.severity.toUpperCase()} ${warning.code}: ${warning.message}`);

const conversionLines = (conversion: { settings: { page: { preset: string; widthMm: number; heightMm: number }; marginMm: { topMm: number }; readerMode: boolean }; warnings: { code: string; severity: string; message: string }[]; timings: Record<string, number>; source: string } | null): string[] =>
  conversion === null
    ? []
    : [
        `converted   ${conversion.source} · ${conversion.settings.page.preset} ${conversion.settings.page.widthMm}×${conversion.settings.page.heightMm}mm · ${conversion.settings.marginMm.topMm}mm margin${conversion.settings.readerMode ? " · reader mode" : ""} · ${Math.round(conversion.timings["totalMs"] ?? 0)}ms`,
        ...warningLines(conversion.warnings),
      ];

async function commandSend(args: ParsedArgs): Promise<void> {
  const { input, converted } = sendTarget(args, args.positional[0]);
  const wait = flagString(args, "wait") ?? "cloud";
  if (wait !== "local" && wait !== "cloud" && wait !== "device") throw new CliExit(EXIT_USAGE);
  const timeoutMs = flagNumber(args, "timeout") ?? 20_000;
  const { conversion } = conversionFlags(args);

  await withEngine(args, async (engine) => {
    if (engine.library().counts.items === 0) await engine.refresh();
    if (converted && Object.keys(conversion).length > 0) input.conversion = conversion;
    if (!converted && flagString(args, "page") !== undefined) throw new EngineError("INVALID_INPUT", "--page only applies to HTML input");

    const previewPath = flagString(args, "preview");
    if (previewPath !== undefined) {
      const preview = await engine.preview(input);
      writeFileSync(previewPath, readFileSync(engine.previewPdf(preview.previewId).path));
      const payload = {
        ok: true,
        code: "OK",
        preview: { previewId: preview.previewId, title: preview.title, pages: preview.pageCount, bytes: preview.bytes, warnings: preview.warnings, provenance: preview.provenance },
        outPath: previewPath,
      };
      if (wantsJson(args)) process.stdout.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload }, null, 2) + "\n");
      else process.stdout.write([`converted ${preview.title} → ${previewPath} (${preview.pageCount ?? "?"} pages)`, ...conversionLines(preview.provenance)].join("\n") + "\n");
      return;
    }

    const { op, reused, converted: usedConverter } = await engine.send(input);
    const driven = await engine.drive(op.op_id, { until: wait, timeoutMs, pollMs: 75 });
    const view = engine.op(driven.op.op_id);
    const pending = !driven.reached && driven.timedOut;
    const payload = {
      ok: !pending && view.state !== "error",
      code: pending ? "PENDING" : view.state === "error" ? (view.error?.code ?? "ERROR") : "OK",
      pending,
      op: view,
      docId: view.docId,
      reused,
      converted: usedConverter,
      conversion: view.conversion,
      warnings: view.conversion?.warnings ?? [],
      reachedLevel: driven.reached,
    };
    if (wantsJson(args)) {
      process.stdout.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload }, null, 2) + "\n");
    } else {
      process.stdout.write(
        [
          `${view.evidence.label} — ${view.title}`,
          `document    ${view.docId}`,
          `evidence    ${view.evidence.detail}`,
          ...conversionLines(view.conversion),
          `strict device proof: ${view.evidence.strictDeviceProof ? "yes" : "no"}`,
          pending ? `still pending after ${timeoutMs}ms (exit ${EXIT_PENDING})` : "",
          view.error === null ? "" : `error       ${view.error.code}: ${view.error.message}`,
        ]
          .filter((line) => line !== "")
          .join("\n") + "\n",
      );
    }
    if (pending) throw new CliExit(EXIT_PENDING, payload);
    if (view.state === "error" && view.retryable === false) throw new CliExit(EXIT_ERROR, payload);
    if (view.state === "error") throw new CliExit(EXIT_PENDING, payload);
  });
}

async function commandConvert(args: ParsedArgs): Promise<void> {
  const target = args.positional[0];
  const out = flagString(args, "out");
  if (target === undefined || out === undefined) throw new CliExit(EXIT_USAGE);
  const { conversion } = conversionFlags(args);
  await withEngine(args, async (engine) => {
    const source: SendInput =
      /^https?:\/\//.test(target)
        ? { source: "cli", html: { kind: "url", value: target } }
        : { source: "cli", html: { kind: "file", value: target } };
    const preview = await engine.preview({ ...source, ...(flagString(args, "title") === undefined ? {} : { title: flagString(args, "title")! }), ...(Object.keys(conversion).length === 0 ? {} : { conversion }) });
    const pdf = engine.previewPdf(preview.previewId);
    writeFileSync(out, readFileSync(pdf.path));
    const payload = { ok: true, code: "OK", outPath: out, pages: preview.pageCount, bytes: preview.bytes, warnings: preview.warnings, provenance: preview.provenance };
    if (wantsJson(args)) process.stdout.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload }, null, 2) + "\n");
    else process.stdout.write([`converted ${preview.title} → ${out} (${preview.pageCount ?? "?"} pages)`, ...conversionLines(preview.provenance)].join("\n") + "\n");
  });
}

async function commandOpen(args: ParsedArgs): Promise<void> {
  const reference = args.positional[0];
  if (reference === undefined) throw new CliExit(EXIT_USAGE);
  await withEngine(args, async (engine) => {
    if (engine.library().counts.items === 0) await engine.refresh();
    const opened = await engine.openDocument(reference);
    emit(
      args,
      { ok: true, code: "OK", item: { id: opened.item.uuid, name: opened.item.visible_name }, pdf: { path: opened.path, cached: opened.cached, bytes: opened.bytes, hash: opened.hash } },
      `${opened.cached ? "cache hit" : "fetched"} ${opened.bytes} bytes → ${opened.path}`,
    );
  });
}

async function commandSync(args: ParsedArgs): Promise<void> {
  const waitMs = flagNumber(args, "wait");
  await withEngine(args, async (engine) => {
    const outcome = await engine.refresh({ force: flagBool(args, "force") });
    const results: { opId: string; level: string; deviceHoldsPdf: boolean | null }[] = [];
    for (const op of engine.store.listActiveOps(engine.config.accountId)) {
      await engine.advance(op.op_id);
    }
    await engine.pollDeviceEvidence();
    if (flagBool(args, "verify")) {
      for (const op of engine.store.listOps(engine.config.accountId, 50)) {
        const verified = await engine.verifyOperation(op.op_id);
        results.push({ opId: op.op_id, level: verified.op.level, deviceHoldsPdf: verified.deviceHoldsPdf });
      }
    }
    void waitMs;
    const library = engine.library();
    emit(
      args,
      { ok: !outcome.stale, code: outcome.stale ? "STALE" : "OK", outcome, verify: results, library: { counts: library.counts, generation: library.generation } },
      [
        outcome.changed ? `changed: +${outcome.itemsAdded} ~${outcome.itemsChanged} -${outcome.itemsRemoved} in ${outcome.durationMs}ms using ${outcome.requests} request(s)` : `no change after ${outcome.requests} root GET in ${outcome.durationMs}ms (generation ${outcome.generation})`,
        outcome.error === undefined ? "" : `error: ${outcome.error} (kept the previous good tree)`,
        results.length === 0 ? "" : formatOpsTable(engine.ops()),
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
  });
}

async function commandOps(args: ParsedArgs): Promise<void> {
  await withEngine(args, async (engine) => {
    const ops = engine.ops().slice(0, flagNumber(args, "limit") ?? 25);
    emit(args, { ok: true, code: "OK", ops }, formatOpsTable(ops));
  });
}

async function commandVerify(args: ParsedArgs): Promise<void> {
  const opId = args.positional[0];
  if (opId === undefined) throw new CliExit(EXIT_USAGE);
  await withEngine(args, async (engine) => {
    await engine.pollDeviceEvidence();
    const verified = await engine.verifyOperation(opId);
    emit(
      args,
      { ok: true, code: "OK", ...verified },
      [
        `${verified.op.evidence.label} — ${verified.op.title}`,
        `cloud: ${verified.op.evidence.detail}`,
        `device probe: ${verified.deviceHoldsPdf === null ? "not observable from this transport" : verified.deviceHoldsPdf ? "PDF bytes present on the target tablet" : "PDF bytes not present on the target tablet (tablets fetch lazily)"}`,
      ].join("\n"),
    );
  });
}

/**
 * The machine-readable half of the skill: what this build offers, what it emits
 * and what its codes mean. An agent can read it instead of parsing help text.
 */
async function commandContract(args: ParsedArgs): Promise<void> {
  const contract = {
    schemaVersion: SCHEMA_VERSION,
    cliVersion: "0.1.0",
    executable: process.argv[1] ?? "remarkable",
    node: process.version,
    commands: [
      { name: "status", json: true, purpose: "library, ops, browser and conversion summary" },
      { name: "list", flags: ["--folder <name|id>", "--all", "--no-sync", "--reconcile"], json: true, purpose: "items and folders as JSON" },
      { name: "send", flags: ["--folder <name|id>", "--title <t>", "--wait local|cloud|device", "--timeout <ms>", "--preview <out.pdf>", "--page <preset>", "--margin-mm <n>", "--reader"], json: true, purpose: "PDF, local HTML or URL to the library" },
      { name: "convert", flags: ["--out <pdf>", "--page <preset>"], json: true, purpose: "HTML to PDF without sending" },
      { name: "ops", json: true, purpose: "recent operations" },
      { name: "verify", json: true, purpose: "re-read the cloud and report the strongest evidence" },
      { name: "auth", subcommands: ["status", "login", "forget"], json: true, purpose: "credential state without values" },
      { name: "browser", subcommands: ["status", "install"], json: true, purpose: "the chromium-headless-shell download" },
      { name: "fixture", subcommands: ["seed"], json: true, purpose: "deterministic demo cloud, no account needed" },
      { name: "serve", json: true, purpose: "loopback HTTP API for the app" },
    ],
    envelope: { success: { ok: true, code: "OK", schemaVersion: SCHEMA_VERSION }, failure: { ok: false, code: "<EngineErrorCode>", error: { message: "string", retryable: "boolean", details: "object" } } },
    exitCodes: { "0": "success", "1": "failure", "2": "pending: the wait target was not reached (not an error)", "3": "usage error", "4": "authentication required" },
    errorCodes: [
      "INVALID_INPUT",
      "NOT_FOUND",
      "FOLDER_NOT_FOUND",
      "AUTH_REQUIRED",
      "TRANSPORT_ERROR",
      "BLOB_MISSING",
      "BLOB_HASH_MISMATCH",
      "ROOT_UNREADABLE",
      "UNSUPPORTED_SCHEMA",
      "ROOT_COMMIT_EXHAUSTED",
      "ROOT_READBACK_MISSING",
      "CONVERTER_FAILED",
      "BROWSER_MISSING",
      "BROWSER_INSTALL_FAILED",
      "BROWSER_INSTALL_UNAVAILABLE",
      "SECRETS_UNAVAILABLE",
      "PENDING",
      "STORE_ERROR",
    ],
    levels: ["local", "uploading", "uploaded", "publishing", "published", "cloud-visible", "waiting-for-device", "tablet-sync-observed", "device-verified"],
    waitTargets: { local: "local", cloud: "cloud-visible", device: "tablet-sync-observed (never device-verified)" },
    pagePresets: ["rm-2", "a4", "letter", "rm-paper-pro"],
    defaultPagePreset: "rm-2",
    warnings: {
      hardFailures: ["NO_SELECTABLE_TEXT", "CONVERSION_EMPTY"],
      text: ["TEXT_LOSS", "CLIPPED_CONTENT", "LOW_TEXT", "FONT_FAILED", "FONT_PENDING", "MATH_ERROR", "MATH_COLLAPSED"],
      layout: ["HORIZONTAL_OVERFLOW", "STICKY_HEADER", "BLANK_PAGE", "SPARSE_PAGE", "TALL_BLOCK", "IMAGE_FAILED"],
      minor: ["IFRAME", "OUTLINE_MISSING", "SETTLE_TIMEOUT", "FUNCTION_TIMEOUT", "SELECTOR_MISSING", "INSPECT_UNAVAILABLE", "METADATA_FAILED", "REQUEST_BLOCKED"],
    },
    identity: { operation: "op_<uuid> (op.opId)", document: "uuid (op.docId, never regenerated on replay)", item: "library item id (uuid)" },
    evidence: { strictDeviceProof: "only a device-side probe sets this; tablet-sync-observed and cloud-visible never do" },
  };
  emit(args, { ok: true, code: "OK", contract }, JSON.stringify(contract, null, 2));
}

async function commandBrowser(args: ParsedArgs): Promise<void> {
  const sub = args.positional[0] ?? "status";
  await withEngine(args, async (engine) => {
    if (sub === "install") {
      if (!wantsJson(args)) process.stderr.write("downloading chromium-headless-shell (one time, about 130 MB)…\n");
      const timeout = flagNumber(args, "timeout") ?? 15 * 60_000;
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (wantsJson(args)) return;
        const megabytes = Math.round(engine.browserStatus().bytesOnDisk / (1024 * 1024));
        const seconds = Math.round((Date.now() - startedAt) / 1000);
        process.stderr.write(`\r${String(seconds).padStart(3)}s · ${megabytes} MB on disk   `);
      }, 1000);
      let browser;
      try {
        browser = await Promise.race([
          engine.installBrowser(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new EngineError("BROWSER_INSTALL_FAILED", "the browser download did not finish in time", { retryable: true })), timeout).unref()),
        ]);
      } finally {
        clearInterval(timer);
        if (!wantsJson(args)) process.stderr.write("\n");
      }
      emit(
        args,
        { ok: browser.installed, code: browser.installed ? "OK" : "BROWSER_INSTALL_FAILED", browser },
        browser.installed
          ? `chromium ready  ${browser.executablePath}\n${Math.round(browser.bytesOnDisk / (1024 * 1024))} MB in ${browser.directory}`
          : `browser download failed: ${browser.error?.message ?? "unknown error"}`,
      );
      if (!browser.installed) process.exitCode = EXIT_ERROR;
      return;
    }
    if (sub !== "status") throw new CliExit(EXIT_USAGE);
    const browser = engine.browserStatus();
    emit(
      args,
      { ok: true, code: "OK", browser },
      [
        `state       ${browser.phase}${browser.installed ? "" : " — HTML conversion will ask for a one-time download"}`,
        `browser     ${browser.channel}${browser.installed ? ` · ${browser.executablePath}` : ""}`,
        `directory   ${browser.directory}${browser.bytesOnDisk > 0 ? ` · ${Math.round(browser.bytesOnDisk / (1024 * 1024))} MB on disk` : " (empty)"}`,
        browser.error === null ? "" : `last error  ${browser.error.message}`,
        browser.installed ? "" : "install     remarkable browser install",
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
  });
}

async function commandAuth(args: ParsedArgs): Promise<void> {
  const sub = args.positional[0] ?? "status";
  const store = resolveSecretStore();
  if (sub === "status") {
    const credentials = await loadCredentials(store);
    const secrets = await store.probe();
    await withEngine(args, async (engine) => {
      const http = engine.config.http;
      const payload = {
        ok: true,
        code: "OK",
        mode: engine.config.mode,
        accountId: engine.config.accountId,
        deviceTokenConfigured: credentials.deviceToken !== null,
        deviceTokenSource: credentials.source,
        deviceId: credentials.deviceId,
        secrets,
        deviceDescription: http?.deviceDescription ?? null,
        hosts: http?.hosts ?? null,
        note:
          engine.config.mode === "fixture"
            ? "fixture mode needs no credentials"
            : "a device token comes from one-time-code pairing and is stored in the macOS Keychain",
      };
      const secretsLine =
        secrets.backend === "macos-keychain"
          ? `keychain      ${secrets.available ? "available" : `unavailable — ${secrets.detail ?? "unknown reason"}`}${secrets.available ? ` · service ${secrets.service}` : ""}`
          : `secrets       ${secrets.backend} — ${secrets.detail ?? "not persisted"}`;
      emit(
        args,
        payload,
        [
          `mode          ${engine.config.mode}`,
          `account       ${engine.config.accountId}`,
          `device token  ${engine.config.mode === "fixture" ? "not required (fixture)" : credentials.deviceToken === null ? "missing — run `remarkable auth login --code <code>`" : `configured via ${credentials.source}`}`,
          credentials.deviceId === null ? "" : `device id     ${credentials.deviceId}`,
          secretsLine,
          engine.config.mode === "http" ? `sync host     ${engine.config.http?.hosts.sync}` : "hosts         unused in fixture mode",
        ]
          .filter((line) => line !== "")
          .join("\n"),
      );
    });
    return;
  }
  if (sub === "login") {
    const code = flagString(args, "code");
    if (code === undefined) throw new CliExit(EXIT_USAGE);
    const authHost = process.env["REMARKABLE_AUTH_HOST"] ?? "https://webapp-prod.cloud.remarkable.engineering";
    const deviceId = flagString(args, "device-id") ?? crypto.randomUUID();
    const result = await registerDevice({ authHost, oneTimeCode: code, deviceId, deviceDescription: "desktop-macos" });
    const storeInKeychain = !flagBool(args, "no-store");
    let stored = false;
    let storeError: string | null = null;
    if (storeInKeychain) {
      try {
        await persistCredentials(store, { deviceId: result.deviceId, deviceToken: result.deviceToken });
        stored = true;
      } catch (error) {
        storeError = error instanceof Error ? error.message : String(error);
      }
    }
    const payload = {
      ok: true,
      code: "OK",
      deviceId: result.deviceId,
      stored,
      secrets: { ...store.describe(), stored },
      ...(storeError === null ? {} : { storeError }),
      deviceToken: flagBool(args, "print-token") ? result.deviceToken : undefined,
    };
    emit(
      args,
      payload,
      [
        `paired device ${result.deviceId}`,
        stored
          ? `stored in ${store.backend}${store.describe().service === "" ? "" : ` · service ${store.describe().service}`} (the token never goes to stdout)`
          : `not stored${storeError === null ? " (--no-store)" : ` — ${storeError}`}`,
        flagBool(args, "print-token") ? `device token (treat as a credential): ${result.deviceToken}` : "device token withheld; re-run with --print-token to see it once",
        stored ? "" : "export REMARKABLE_DEVICE_TOKEN for this session if the keychain is unavailable",
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
    if (!stored && storeError !== null) process.exitCode = EXIT_ERROR;
    return;
  }
  if (sub === "forget") {
    const removed = await forgetCredentials(store);
    emit(
      args,
      { ok: true, code: "OK", removed, secrets: store.describe() },
      removed.deviceToken || removed.deviceId
        ? "forgot the stored device credentials; run `remarkable auth login --code <code>` to pair again"
        : "nothing was stored, so nothing was removed",
    );
    return;
  }
  throw new CliExit(EXIT_USAGE);
}

async function commandDevice(args: ParsedArgs): Promise<void> {
  const sub = args.positional[0] ?? "status";
  await withEngine(args, async (engine) => {
    if (engine.config.mode !== "fixture") throw new EngineError("INVALID_INPUT", "device simulation is fixture-only");
    if (sub === "status" || sub === "sync" || sub === "open") {
      if (engine.library().counts.items === 0) await engine.refresh();
      if (sub === "sync") await engine.simulateDeviceSync();
      if (sub === "open") {
        const reference = args.positional[1];
        if (reference === undefined) throw new CliExit(EXIT_USAGE);
        const item = engine.catalog.resolveItem(reference);
        await engine.openOnDevice(item.uuid);
      }
      const result = await engine.pollDeviceEvidence();
      const status = engine.status();
      emit(
        args,
        { ok: true, code: "OK", device: status.device, events: engine.deviceEvents(10), ...result },
        [
          `simulated tablet ${status.device.name ?? status.device.id}`,
          `events ingested: ${result.newEvents} · operations updated: ${result.updated}`,
          ...engine.deviceEvents(5).map((event) => `  #${event.seq} ${event.event} generation ${event.generation ?? "?"} doc ${event.doc_uuid?.slice(0, 8) ?? "—"} at ${relativeTime(event.at)}`),
        ].join("\n"),
      );
      return;
    }
    throw new CliExit(EXIT_USAGE);
  });
}

async function commandFixture(args: ParsedArgs): Promise<void> {
  const sub = args.positional[0] ?? "seed";
  if (sub !== "seed") throw new CliExit(EXIT_USAGE);
  const options = engineOptions(args);
  const home = options.home ?? join(process.env["HOME"] ?? ".", ".remarkable");
  const dir = options.fixtureDir ?? join(home, "demo-cloud");
  mkdirSync(home, { recursive: true });
  const items = flagNumber(args, "items");
  if (flagBool(args, "demo") || items === undefined) {
    const result = seedDemoLibrary({ dir, accountId: options.accountId ?? "demo" });
    emit(
      args,
      { ok: true, code: "OK", fixture: { ...result, dir } },
      [`seeded demo library at ${dir}: ${result.documents} papers in ${result.folders} folders (generation ${result.generation})`, `run: remarkable list --home ${home} --fixture ${dir}`].join("\n"),
    );
    return;
  }
  const result = seedFixtureCloud({
    dir,
    items,
    folders: flagNumber(args, "folders") ?? Math.max(1, Math.round(items / 40)),
    pdfDocuments: flagNumber(args, "pdfs") ?? Math.min(8, items),
    seed: flagNumber(args, "seed") ?? 7,
    accountId: options.accountId ?? "demo",
    schemaVersion: 4,
  });
  emit(
    args,
    { ok: true, code: "OK", fixture: { ...result, dir } },
    `seeded ${result.entries} catalog entries (${result.documents} documents, ${result.pdfDocuments} with PDF bytes) at ${dir}`,
  );
}

interface BenchSample {
  coldMs: number[];
  warmMs: number[];
  warmCheckMs: number[];
  warmCheckRequests: number[];
  openColdMs: number[];
  openWarmMs: number[];
}

const runChild = (scriptPath: string, argv: readonly string[]): Promise<{ ms: number; stdout: string }> =>
  new Promise((resolve, reject) => {
    const started = performance.now();
    execFile(process.execPath, [scriptPath, ...argv], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const ms = performance.now() - started;
      if (error !== null) {
        reject(new Error(`${error.message}\n${stderr}`));
        return;
      }
      resolve({ ms, stdout });
    });
  });

async function commandBench(args: ParsedArgs): Promise<void> {
  const corpusSize = flagNumber(args, "items") ?? 3000;
  const runs = flagNumber(args, "runs") ?? 7;
  const workspace = mkdtempSync(join(tmpdir(), "remarkable-bench-"));
  const cloudDir = join(workspace, "cloud");
  const scriptPath = fileURLToPath(new URL("./main.js", import.meta.url));
  const samples: BenchSample = { coldMs: [], warmMs: [], warmCheckMs: [], warmCheckRequests: [], openColdMs: [], openWarmMs: [] };
  try {
    const seedStarted = performance.now();
    const seeded = seedFixtureCloud({ dir: cloudDir, items: corpusSize, folders: Math.max(1, Math.round(corpusSize / 40)), pdfDocuments: 6, seed: 11, accountId: "bench", schemaVersion: 4 });
    const seedMs = performance.now() - seedStarted;

    const cloud = new FixtureCloud(cloudDir);
    const pdfDocId = (() => {
      const { entries } = cloud.readRootEntries();
      for (const entry of entries) {
        const itemEntries = cloud.readItemIndex(entry.id);
        if (itemEntries.some((candidate) => candidate.id.endsWith(".pdf"))) return entry.id;
      }
      return undefined;
    })();

    for (let run = 0; run < runs; run++) {
      const home = join(workspace, `cold-${run}`);
      const { ms, stdout } = await runChild(scriptPath, ["list", "--json", "--home", home, "--fixture", cloudDir]);
      const parsed = JSON.parse(stdout) as { counts: { shown: number } };
      if (parsed.counts.shown < corpusSize * 0.9) throw new Error(`cold list returned ${parsed.counts.shown} of ${corpusSize} items`);
      samples.coldMs.push(ms);
      rmSync(home, { recursive: true, force: true });
    }

    const warmHome = join(workspace, "warm");
    await runChild(scriptPath, ["sync", "--json", "--home", warmHome, "--fixture", cloudDir]);
    for (let run = 0; run < runs; run++) {
      const { ms, stdout } = await runChild(scriptPath, ["list", "--json", "--no-sync", "--home", warmHome, "--fixture", cloudDir]);
      const parsed = JSON.parse(stdout) as { counts: { shown: number } };
      if (parsed.counts.shown < corpusSize * 0.9) throw new Error(`warm list returned ${parsed.counts.shown} of ${corpusSize} items`);
      samples.warmMs.push(ms);
    }
    for (let run = 0; run < runs; run++) {
      const { ms, stdout } = await runChild(scriptPath, ["list", "--json", "--reconcile", "--home", warmHome, "--fixture", cloudDir]);
      const parsed = JSON.parse(stdout) as { counts: { shown: number }; library: { requestCount: number } };
      if (parsed.counts.shown < corpusSize * 0.9) throw new Error(`warm+root list returned ${parsed.counts.shown} of ${corpusSize} items`);
      samples.warmCheckMs.push(ms);
      samples.warmCheckRequests.push(parsed.library.requestCount);
    }

    if (pdfDocId !== undefined) {
      for (let run = 0; run < runs; run++) {
        const home = join(workspace, `opencold-${run}`);
        await runChild(scriptPath, ["sync", "--json", "--home", home, "--fixture", cloudDir]);
        const { ms } = await runChild(scriptPath, ["open", pdfDocId, "--json", "--home", home, "--fixture", cloudDir]);
        samples.openColdMs.push(ms);
        rmSync(home, { recursive: true, force: true });
      }
      for (let run = 0; run < runs; run++) {
        const { ms } = await runChild(scriptPath, ["open", pdfDocId, "--json", "--home", warmHome, "--fixture", cloudDir]);
        samples.openWarmMs.push(ms);
      }
    }

    const cold = summarise(samples.coldMs);
    const warm = summarise(samples.warmMs);
    const warmCheck = summarise(samples.warmCheckMs);
    const openCold = summarise(samples.openColdMs);
    const openWarm = summarise(samples.openWarmMs);
    const payload = {
      ok: true,
      code: "OK",
      benchmark: {
        name: "launch-to-usable-list",
        what: "spawn `remarkable list --json`, engine start, SQLite open, first usable list on stdout",
        corpus: { items: seeded.entries, documents: seeded.documents, folders: seeded.folders, pdfDocuments: seeded.pdfDocuments, seedMs: Math.round(seedMs) },
        runs,
        cold: { ...cold, definition: "empty local store, full cold reconcile of every item index and metadata blob" },
        warm: { ...warm, definition: "populated store, cache-only serve: no network at all" },
        warmAfterRootCheck: { ...warmCheck, requestsPerRun: samples.warmCheckRequests, definition: "populated store, unchanged cloud root: exactly one root GET before the list is printed" },
        openPaperCold: { ...openCold, definition: "fresh store, PDF not cached: one blob GET from the fake cloud" },
        openPaperWarm: { ...openWarm, definition: "PDF already in the content-addressed cache" },
        node: process.version,
        platform: `${process.platform} ${process.arch}`,
        cpus: (await import("node:os")).cpus().length,
      },
    };
    if (wantsJson(args)) {
      process.stdout.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...payload }, null, 2) + "\n");
    } else {
      const line = (name: string, stats: ReturnType<typeof summarise>): string => `${name.padEnd(22)} n=${String(stats.count).padEnd(3)} p50 ${stats.p50.toFixed(1)}ms  p95 ${stats.p95.toFixed(1)}ms  min ${stats.min.toFixed(1)}ms`;
      process.stdout.write(
        [
          `corpus: ${seeded.entries} entries (${seeded.documents} documents, ${seeded.pdfDocuments} with PDFs) seeded in ${Math.round(seedMs)}ms`,
          line("cold launch→list", cold),
          line("warm launch→list", warm),
          line("warm + root check", warmCheck),
          line("cold open paper", openCold),
          line("warm open paper", openWarm),
          `node ${process.version} · ${payload.benchmark.cpus} cpus`,
        ].join("\n") + "\n",
      );
    }
    writeFileSync(join(workspace, "bench.json"), JSON.stringify(payload, null, 2));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function commandServe(args: ParsedArgs): Promise<void> {
  const port = flagNumber(args, "port") ?? 7767;
  const engine = createEngine(engineOptions(args, await credentialOverrides(args)));
  await engine.initialise();
  const { createEngineServer } = await import("@remarkable/engine/server");
  const running = await createEngineServer({ port, engine });
  const banner = { schemaVersion: SCHEMA_VERSION, ok: true, code: "OK", url: running.url, mode: engine.config.mode, home: engine.config.home };
  process.stdout.write(JSON.stringify(banner) + "\n");
  const shutdown = async (): Promise<void> => {
    await running.close();
    engine.close();
    process.exit(EXIT_OK);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  // A shell that is force-quit never runs its cleanup, so the engine watches its
  // parent and leaves when the window goes away. No orphan process, no daemon.
  const parentPid = flagNumber(args, "parent-pid");
  if (parentPid !== undefined) {
    const timer = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        void shutdown();
      }
    }, 4000);
    timer.unref();
  }

  await new Promise<void>(() => undefined);
}

async function dispatch(args: ParsedArgs): Promise<void> {
  switch (args.command) {
    case "status":
      return commandStatus(args);
    case "list":
      return commandList(args);
    case "send":
      return commandSend(args);
    case "convert":
      return commandConvert(args);
    case "open":
      return commandOpen(args);
    case "sync":
      return commandSync(args);
    case "ops":
      return commandOps(args);
    case "verify":
      return commandVerify(args);
    case "contract":
      return commandContract(args);
    case "browser":
      return commandBrowser(args);
    case "auth":
      return commandAuth(args);
    case "device":
      return commandDevice(args);
    case "fixture":
      return commandFixture(args);
    case "bench":
      return commandBench(args);
    case "serve":
      return commandServe(args);
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return;
    case "version":
    case "--version":
      process.stdout.write("remarkable 0.1.0\n");
      return;
    default:
      process.stderr.write(`unknown command '${args.command}'\n\n${HELP}`);
      throw new CliExit(EXIT_USAGE);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  try {
    await dispatch(args);
    process.exitCode = EXIT_OK;
  } catch (error) {
    if (error instanceof CliExit) {
      process.exitCode = error.code;
      if (error.code === EXIT_USAGE) process.stderr.write(HELP);
      return;
    }
    if (error instanceof EngineError) {
      const exitCode = error.code === "PENDING" ? EXIT_PENDING : error.code === "AUTH_REQUIRED" ? EXIT_AUTH : error.code === "INVALID_INPUT" ? EXIT_USAGE : EXIT_ERROR;
      if (wantsJson(args)) {
        process.stdout.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ok: false, code: error.code, error: { message: error.message, retryable: isRetryableError(error), details: error.details } }, null, 2) + "\n");
      } else {
        process.stderr.write(`${error.code}: ${error.message}\n`);
      }
      process.exitCode = exitCode;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson(args)) process.stdout.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ok: false, code: "ERROR", error: { message } }, null, 2) + "\n");
    else process.stderr.write(`error: ${message}\n`);
    process.exitCode = EXIT_ERROR;
  }
}

// run when invoked directly (dist/main.js) or through the package bin, which
// sets REMARKABLE_CLI_ENTRY before importing this module
if (process.env["REMARKABLE_CLI_ENTRY"] === "1" || (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1])) {
  void main();
}

export { levelFromOpState, reachedLevel };
export type { OpView };
