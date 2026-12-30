import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { Engine } from "./engine.js";
import { agentContract } from "./contract.js";
import { EngineError, isRetryableError } from "./errors.js";
import type { SendInput } from "./send.js";
import type { ConverterOptions, PagePreset } from "./converter/types.js";

export interface ServerOptions {
  port: number;
  host?: string;
  engine: Engine;
  /** reconcile once at startup and keep polling in the background */
  backgroundRefresh?: boolean;
}

const json = (response: ServerResponse, status: number, body: unknown): void => {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.byteLength),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  response.end(payload);
};

const readBody = async (request: IncomingMessage, limitBytes = 128 * 1024 * 1024): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    total += buffer.byteLength;
    if (total > limitBytes) throw new EngineError("INVALID_INPUT", `request body exceeded ${limitBytes} bytes`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
};

const readJson = async <T>(request: IncomingMessage): Promise<T> => {
  const raw = await readBody(request);
  if (raw.byteLength === 0) return {} as T;
  try {
    return JSON.parse(raw.toString("utf8")) as T;
  } catch {
    throw new EngineError("INVALID_INPUT", "request body was not valid JSON");
  }
};

function conversionOptions(body: { page?: unknown; marginMm?: unknown; readerMode?: unknown; inspect?: unknown; timeoutMs?: unknown; allowHttpErrors?: unknown; waitForSelector?: unknown }): ConverterOptions {
  const options: ConverterOptions = {};
  if (typeof body.page === "string") options.page = body.page as PagePreset;
  if (typeof body.marginMm === "number") options.marginMm = body.marginMm;
  if (typeof body.readerMode === "boolean") options.readerMode = body.readerMode;
  if (typeof body.inspect === "boolean") options.inspect = body.inspect;
  if (typeof body.timeoutMs === "number") options.timeoutMs = body.timeoutMs;
  if (typeof body.allowHttpErrors === "boolean") options.allowHttpErrors = body.allowHttpErrors;
  if (typeof body.waitForSelector === "string") options.waitForSelector = body.waitForSelector;
  return options;
}

export interface RunningServer {
  port: number;
  url: string;
  close: () => Promise<void>;
}

/**
 * The local boundary the app and the CLI share: plain HTTP on loopback, no
 * unmanaged daemon, and no credential of its own. It fronts an engine that only
 * reads the user's own account data.
 */
export function createEngineServer(options: ServerOptions): Promise<RunningServer> {
  const engine = options.engine;
  const host = options.host ?? "127.0.0.1";
  const inFlight = new Map<string, Promise<unknown>>();

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${host}`);
    const path = url.pathname;
    if (process.env["REMARKABLE_HTTP_LOG"] === "1") {
      process.stdout.write(`[http] ${request.method ?? "GET"} ${path}\n`);
    }
    try {
      if (request.method === "OPTIONS") {
        json(response, 204, {});
        return;
      }
      if (request.method === "GET" && path === "/api/health") {
        json(response, 200, { ok: true, version: "0.1.0", mode: engine.config.mode, readyAt: engine.startedAt });
        return;
      }
      if (request.method === "GET" && path === "/api/status") {
        json(response, 200, { ok: true, status: engine.status() });
        return;
      }
      if (request.method === "GET" && path === "/api/contract") {
        // the same object `remarkable contract --json` prints; agents using HTTP need no CLI text
        json(response, 200, { schemaVersion: agentContract().schemaVersion, ok: true, code: "OK", contract: agentContract() });
        return;
      }
      if (request.method === "GET" && path === "/api/browser") {
        json(response, 200, { ok: true, browser: engine.browserStatus() });
        return;
      }
      if (request.method === "POST" && path === "/api/browser/install") {
        const body = await readJson<{ wait?: boolean }>(request);
        if (body.wait === true) {
          const browser = await engine.installBrowser();
          json(response, 200, { ok: browser.installed, browser });
          return;
        }
        json(response, 202, { ok: true, browser: engine.startBrowserInstall() });
        return;
      }
      if (request.method === "GET" && path === "/api/library") {
        const includeHidden = url.searchParams.get("include_hidden") === "1";
        json(response, 200, { ok: true, library: engine.library({ includeHidden }) });
        return;
      }
      if (request.method === "GET" && path === "/api/ops") {
        json(response, 200, { ok: true, ops: engine.ops() });
        return;
      }
      if (request.method === "GET" && path === "/api/events") {
        json(response, 200, { ok: true, events: engine.events(Number(url.searchParams.get("limit") ?? 50)) });
        return;
      }
      if (request.method === "POST" && path === "/api/refresh") {
        const body = await readJson<{ force?: boolean }>(request);
        const outcome = await engine.refresh({ force: body.force ?? false });
        json(response, 200, { ok: true, outcome });
        return;
      }
      if (request.method === "POST" && path === "/api/convert") {
        const body = await readJson<{ url?: string; html?: string; path?: string; title?: string; page?: string; marginMm?: number; readerMode?: boolean; inspect?: boolean; timeoutMs?: number; allowHttpErrors?: boolean; waitForSelector?: string }>(request);
        const conversion = conversionOptions(body);
        const preview = await engine.preview({
          source: "ui",
          ...(body.path === undefined ? {} : { filePath: body.path }),
          ...(body.title === undefined ? {} : { title: body.title }),
          ...(body.url === undefined ? {} : { html: { kind: "url" as const, value: body.url } }),
          ...(body.html === undefined ? {} : { html: { kind: "html" as const, value: body.html } }),
          ...(Object.keys(conversion).length === 0 ? {} : { conversion }),
        });
        json(response, 200, { ok: true, preview: preview, pdfUrl: `/api/previews/${preview.previewId}/pdf` });
        return;
      }
      const previewMatch = /^\/api\/previews\/([^/]+)\/pdf$/.exec(path);
      if (request.method === "GET" && previewMatch !== null) {
        const opened = engine.previewPdf(decodeURIComponent(previewMatch[1]!));
        const bytes = readFileSync(opened.path);
        response.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
          "X-Remarkable-Cached": "1",
        });
        response.end(bytes);
        return;
      }
      if (request.method === "GET" && path === "/api/previews") {
        json(response, 200, { ok: true, previews: engine.previews() });
        return;
      }
      if (request.method === "POST" && path === "/api/send") {
        const body = await readJson<{ path?: string; html?: string; url?: string; title?: string; folder?: string; idempotencyKey?: string; previewId?: string; conversion?: Record<string, unknown> }>(request);
        const conversion = conversionOptions(body.conversion ?? {});
        const input: SendInput = {
          source: "ui",
          ...(body.previewId === undefined ? {} : { previewId: body.previewId }),
          ...(Object.keys(conversion).length === 0 ? {} : { conversion }),
          ...(body.path === undefined ? {} : { filePath: body.path }),
          ...(body.title === undefined ? {} : { title: body.title }),
          ...(body.folder === undefined ? {} : { folder: body.folder }),
          ...(body.idempotencyKey === undefined ? {} : { idempotencyKey: body.idempotencyKey }),
          ...(body.html === undefined ? {} : { html: { kind: "html" as const, value: body.html } }),
          ...(body.url === undefined ? {} : { html: { kind: "url" as const, value: body.url } }),
        };
        const { op, reused, converted } = await engine.send(input);
        void engine.advance(op.op_id).then(() => engine.pollDeviceEvidence()).catch(() => undefined);
        json(response, 200, { ok: true, op: engine.op(op.op_id), reused, converted });
        return;
      }
      if (request.method === "POST" && path === "/api/upload") {
        const folder = url.searchParams.get("folder") ?? undefined;
        const title = url.searchParams.get("title") ?? undefined;
        const bytes = await readBody(request);
        const { op, converted } = await engine.send({
          bytes: new Uint8Array(bytes),
          source: "ui",
          ...(folder === undefined ? {} : { folder }),
          ...(title === undefined ? {} : { title }),
        });
        void engine.advance(op.op_id).then(() => engine.pollDeviceEvidence()).catch(() => undefined);
        json(response, 200, { ok: true, op: engine.op(op.op_id), converted });
        return;
      }
      const opMatch = /^\/api\/ops\/([^/]+)(?:\/(advance|retry))?$/.exec(path);
      if (opMatch !== null) {
        const opId = decodeURIComponent(opMatch[1]!);
        const action = opMatch[2];
        if (request.method === "GET" && action === undefined) {
          json(response, 200, { ok: true, op: engine.op(opId) });
          return;
        }
        if (request.method === "POST" && action === "advance") {
          if (!inFlight.has(opId)) inFlight.set(opId, engine.advance(opId).finally(() => inFlight.delete(opId)));
          await inFlight.get(opId);
          await engine.pollDeviceEvidence();
          json(response, 200, { ok: true, op: engine.op(opId) });
          return;
        }
        if (request.method === "POST" && action === "retry") {
          engine.retry(opId);
          void engine.advance(opId).catch(() => undefined);
          json(response, 200, { ok: true, op: engine.op(opId) });
          return;
        }
      }
      const pdfMatch = /^\/api\/items\/([^/]+)\/pdf$/.exec(path);
      if (request.method === "GET" && pdfMatch !== null) {
        const reference = decodeURIComponent(pdfMatch[1]!);
        const opened = await engine.openDocument(reference);
        const bytes = readFileSync(opened.path);
        response.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
          "X-Remarkable-Cached": opened.cached ? "1" : "0",
          "X-Remarkable-Hash": opened.hash,
        });
        response.end(bytes);
        return;
      }
      if (request.method === "POST" && path === "/api/device/sync") {
        await engine.simulateDeviceSync();
        const result = await engine.pollDeviceEvidence();
        json(response, 200, { ok: true, ...result });
        return;
      }
      const deviceOpen = /^\/api\/device\/open\/([^/]+)$/.exec(path);
      if (request.method === "POST" && deviceOpen !== null) {
        await engine.openOnDevice(decodeURIComponent(deviceOpen[1]!));
        await engine.pollDeviceEvidence();
        json(response, 200, { ok: true });
        return;
      }
      if (request.method === "GET" && path === "/api/device/events") {
        json(response, 200, { ok: true, events: engine.deviceEvents(Number(url.searchParams.get("limit") ?? 20)) });
        return;
      }
      if (request.method === "POST" && path === "/api/verify") {
        const body = await readJson<{ opId: string }>(request);
        const result = await engine.verifyOperation(body.opId);
        json(response, 200, { ok: true, ...result });
        return;
      }
      json(response, 404, { ok: false, error: { code: "NOT_FOUND", message: `no route for ${request.method} ${path}` } });
    } catch (error) {
      const engineError = error instanceof EngineError ? error : new EngineError("STORE_ERROR", error instanceof Error ? error.message : String(error));
      json(response, engineError.code === "NOT_FOUND" ? 404 : engineError.code === "INVALID_INPUT" ? 400 : 500, {
        ok: false,
        error: { code: engineError.code, message: engineError.message, retryable: isRetryableError(engineError), details: engineError.details },
      });
    }
  });

  const timers: NodeJS.Timeout[] = [];
  const loop = async (): Promise<void> => {
    try {
      await engine.refresh();
      await engine.pollDeviceEvidence();
      for (const op of engine.store.listActiveOps(engine.config.accountId)) {
        if (op.state === "cloud-visible" || op.state === "waiting-for-device" || op.state === "tablet-sync-observed") continue;
        await engine.advance(op.op_id);
      }
    } catch {
      // the background loop is best effort; /api/status carries the last error
    }
  };

  return new Promise<RunningServer>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : options.port;
      if (options.backgroundRefresh !== false) {
        void loop();
        const timer = setInterval(() => void loop(), Math.max(5_000, engine.config.tunables.pollIntervalMs));
        timer.unref();
        timers.push(timer);
        // A device observer (the fixture tablet today, notifications later) is cheap
        // to poll and is what makes progress states move without a manual refresh.
        if (engine.transport.device !== undefined) {
          const deviceTimer = setInterval(() => {
            void engine.pollDeviceEvidence().catch(() => undefined);
          }, 2_000);
          deviceTimer.unref();
          timers.push(deviceTimer);
        }
      }
      resolve({
        port,
        url: `http://${host}:${port}`,
        close: () =>
          new Promise<void>((closeResolve) => {
            for (const timer of timers) clearInterval(timer);
            server.close(() => closeResolve());
          }),
      });
    });
  });
}
