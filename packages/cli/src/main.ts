import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
} from "@remarkable/engine";
import { registerDevice } from "@remarkable/engine";
import { flagBool, flagNumber, flagString, parseArgs, type ParsedArgs } from "./args.js";
import { formatList, formatOpsTable, relativeTime } from "./format.js";

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_PENDING = 2;
const EXIT_USAGE = 3;
const EXIT_AUTH = 4;

const HELP = `remarkable — fast local reMarkable paper reader and sender

Usage:
  remarkable status [--json]
  remarkable list [--json] [--folder <name>] [--all] [--no-sync] [--reconcile]
  remarkable send <file.pdf|page.html|https://…> [--folder <name|id>] [--title <t>]
                   [--wait local|cloud|device] [--timeout <ms>] [--json]
                   [--idempotency-key <k>] [--as-html]
  remarkable open <name|id> [--json]
  remarkable sync [--json] [--force] [--verify] [--wait <ms>]
  remarkable ops [--json] [--limit <n>]
  remarkable verify <opId> [--json]
  remarkable auth status [--json]
  remarkable auth login --code <8 chars> [--json] [--print-token]
  remarkable device status|sync|open <name|id> [--json]     (fixture transport only)
  remarkable fixture seed [--demo | --items <n> --folders <n>] [--json]
  remarkable bench [--items <n>] [--runs <n>] [--json]
  remarkable serve [--port <n>]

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
    process.stdout.write(JSON.stringify({ ...payload }, null, 2) + "\n");
  } else {
    process.stdout.write(human + "\n");
  }
}

async function withEngine<T>(args: ParsedArgs, fn: (engine: Engine) => Promise<T>, overrides: Partial<EngineOptions> = {}): Promise<T> {
  const engine = createEngine(engineOptions(args, overrides));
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
    if (folder !== undefined) {
      const target = library.folders.find((candidate) => candidate.name.toLowerCase() === folder.toLowerCase());
      if (target === undefined) throw new EngineError("FOLDER_NOT_FOUND", `no folder named '${folder}'`, { details: { folders: library.folders.map((f) => f.name) } });
      items = items.filter((item) => item.parent === target.id);
    }
    emit(
      args,
      {
        ok: true,
        code: "OK",
        refreshed,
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

async function commandSend(args: ParsedArgs): Promise<void> {
  const target = args.positional[0];
  if (target === undefined) throw new CliExit(EXIT_USAGE);
  const wait = flagString(args, "wait") ?? "cloud";
  if (wait !== "local" && wait !== "cloud" && wait !== "device") throw new CliExit(EXIT_USAGE);
  const timeoutMs = flagNumber(args, "timeout") ?? 20_000;

  await withEngine(args, async (engine) => {
    if (engine.library().counts.items === 0) await engine.refresh();
    const input: SendInput = {
      source: "cli",
      ...(flagString(args, "title") === undefined ? {} : { title: flagString(args, "title")! }),
      ...(flagString(args, "folder") === undefined ? {} : { folder: flagString(args, "folder")! }),
      ...(flagString(args, "idempotency-key") === undefined ? {} : { idempotencyKey: flagString(args, "idempotency-key")! }),
      ...(/^https?:\/\//.test(target) || flagBool(args, "as-html")
        ? { html: { kind: /^https?:\/\//.test(target) ? ("url" as const) : ("file" as const), value: target } }
        : { filePath: target }),
    };
    const { op, reused, converted } = await engine.send(input);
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
      converted,
      reachedLevel: driven.reached,
    };
    if (wantsJson(args)) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    } else {
      process.stdout.write(
        [
          `${view.evidence.label} — ${view.title}`,
          `document    ${view.docId}`,
          `evidence    ${view.evidence.detail}`,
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

async function commandAuth(args: ParsedArgs): Promise<void> {
  const sub = args.positional[0] ?? "status";
  if (sub === "status") {
    await withEngine(args, async (engine) => {
      const http = engine.config.http;
      const configured = http !== undefined && http.deviceToken !== undefined && http.deviceToken !== "";
      const payload = {
        ok: true,
        code: "OK",
        mode: engine.config.mode,
        accountId: engine.config.accountId,
        deviceTokenConfigured: configured,
        deviceDescription: http?.deviceDescription ?? null,
        hosts: http?.hosts ?? null,
        note: engine.config.mode === "fixture" ? "fixture mode needs no credentials" : "a device token comes from one-time-code pairing and belongs in the keychain",
      };
      emit(
        args,
        payload,
        [
          `mode          ${engine.config.mode}`,
          `account       ${engine.config.accountId}`,
          `device token  ${engine.config.mode === "fixture" ? "not required (fixture)" : configured ? "configured via env/config" : "missing — run `remarkable auth login --code <code>`"}`,
          engine.config.mode === "http" ? `sync host     ${engine.config.http?.hosts.sync}` : "hosts         unused in fixture mode",
        ].join("\n"),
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
    const payload = {
      ok: true,
      code: "OK",
      deviceId: result.deviceId,
      deviceToken: flagBool(args, "print-token") ? result.deviceToken : undefined,
      keychain: {
        service: "remarkable",
        account: result.deviceId,
        note: "this slice documents the keychain item; the shell writes it. Export REMARKABLE_DEVICE_TOKEN for now.",
      },
    };
    emit(
      args,
      payload,
      [
        `paired device ${result.deviceId}`,
        flagBool(args, "print-token") ? `device token (treat as a credential): ${result.deviceToken}` : "device token withheld; re-run with --print-token to see it once",
        "keychain item: service=remarkable account=<deviceId> (documented, not written by the CLI in this slice)",
      ].join("\n"),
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
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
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
  const engine = createEngine(engineOptions(args));
  await engine.initialise();
  const { createEngineServer } = await import("@remarkable/engine/server");
  const running = await createEngineServer({ port, engine });
  const banner = { ok: true, code: "OK", url: running.url, mode: engine.config.mode, home: engine.config.home };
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
    case "open":
      return commandOpen(args);
    case "sync":
      return commandSync(args);
    case "ops":
      return commandOps(args);
    case "verify":
      return commandVerify(args);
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
        process.stdout.write(JSON.stringify({ ok: false, code: error.code, error: { message: error.message, retryable: isRetryableError(error), details: error.details } }, null, 2) + "\n");
      } else {
        process.stderr.write(`${error.code}: ${error.message}\n`);
      }
      process.exitCode = exitCode;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson(args)) process.stdout.write(JSON.stringify({ ok: false, code: "ERROR", error: { message } }, null, 2) + "\n");
    else process.stderr.write(`error: ${message}\n`);
    process.exitCode = EXIT_ERROR;
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) void main();

export { levelFromOpState, reachedLevel };
export type { OpView };
