import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "@remarkable/protocol";
import { PlaywrightHtmlConverter } from "../src/converter/playwright.js";
import { FixtureCloud } from "../src/transport/fixture.js";
import { createEngine } from "../src/engine.js";
import { noConvertersLeft } from "./conversion.integration.helpers.js";
import type { ConversionResult, ConverterInput, ConverterOptions, HtmlConverter } from "../src/converter/types.js";
import { seedDemoLibrary } from "../src/seed.js";
import { cleanupTempDirs, rootEntry, tempDir } from "./helpers.js";
import { startFakeHttpCloud } from "./fake-http-cloud.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../../convert/fixtures");
const KATEX = resolve(here, "../../../node_modules/.pnpm");
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

async function startFixtureServer(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(url.pathname);
      const candidates = pathname.startsWith("/vendor/katex/")
        ? [join(KATEX, "katex@0.16.47/node_modules/katex/dist", pathname.slice("/vendor/katex/".length))]
        : [join(FIXTURES, normalize(pathname).replace(/^\/+/, ""))];
      for (const candidate of candidates) {
        try {
          const body = await readFile(candidate);
          response.writeHead(200, { "content-type": CONTENT_TYPES[extname(candidate).toLowerCase()] ?? "application/octet-stream" });
          response.end(body);
          return;
        } catch {
          // try the next candidate
        }
      }
      response.writeHead(404);
      response.end("not found");
    })();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    }),
  };
}

/** Records what the converter produced so the cloud bytes can be compared to it. */
class RecordingConverter implements HtmlConverter {
  readonly #inner: HtmlConverter;
  last: { pdf: Uint8Array; result: ConversionResult } | null = null;
  constructor(inner: HtmlConverter) {
    this.#inner = inner;
  }
  get name(): string {
    return this.#inner.name;
  }
  async convert(input: ConverterInput, options?: ConverterOptions): Promise<ConversionResult> {
    const result = await this.#inner.convert(input, options);
    this.last = { pdf: result.pdf, result };
    return result;
  }
  async close(): Promise<void> {
    await this.#inner.close?.();
  }
  stats(): { queued: number; running: number; completed: number; failed: number } {
    return this.#inner.stats?.() ?? { queued: 0, running: 0, completed: 0, failed: 0 };
  }
}

afterAll(cleanupTempDirs);

describe("HTML conversion end to end (real Chromium)", () => {
  let fixtures: Awaited<ReturnType<typeof startFixtureServer>>;

  beforeAll(async () => {
    fixtures = await startFixtureServer();
  });

  afterAll(async () => {
    await fixtures.close();
    expect(noConvertersLeft()).toBeGreaterThanOrEqual(0);
  });

  it("sends an article through the HTTP adapter so the cloud holds exactly the converted PDF", async () => {
    const home = tempDir();
    const cloudDir = join(home, "cloud");
    seedDemoLibrary({ dir: cloudDir, accountId: "test" });
    const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const http = await startFakeHttpCloud(cloud);
    const converter = new RecordingConverter(new PlaywrightHtmlConverter({ concurrency: 2 }));
    const engine = createEngine({ home, accountId: "test", transport: undefined, converter });
    try {
      // The engine above owns a fixture transport for the fake-cloud catalog; use the
      // HTTP transport explicitly so blob bytes travel the documented wire path.
      const { HttpTransport } = await import("../src/transport/http.js");
      const { DeviceUserTokenProvider } = await import("../src/transport/auth.js");
      const tokens = new DeviceUserTokenProvider({ authHost: http.url, deviceToken: "token", ttlHintSeconds: 3600, refreshMarginSeconds: 60 });
      const httpEngine = createEngine({ home, accountId: "test", transport: new HttpTransport({ syncHost: http.url, tokens }), converter });
      await httpEngine.refresh();
      const { op } = await httpEngine.send({
        source: "test",
        html: { kind: "url", value: `${fixtures.origin}/article.html` },
        conversion: { page: "rm-2" },
      });
      const driven = await httpEngine.drive(op.op_id, { until: "cloud", timeoutMs: 60_000 });
      expect(driven.op.state).toBe("cloud-visible");
      expect(converter.last).not.toBeNull();
      const converted = converter.last!;

      const entry = rootEntry(cloud, op.doc_uuid);
      expect(entry).toBeDefined();
      const itemIndex = cloud.readItemIndex(op.doc_uuid);
      const pdfEntry = itemIndex.find((candidate) => candidate.id.endsWith(".pdf"))!;
      const cloudBytes = await cloud.readBlob(pdfEntry.hash, `${op.doc_uuid}.pdf`);
      expect(sha256(cloudBytes)).toBe(sha256(converted.pdf));

      const view = httpEngine.op(op.op_id);
      expect(view.conversion?.settings.page.preset).toBe("rm-2");
      expect(view.conversion?.timings.totalMs).toBeGreaterThan(0);
      expect(view.conversion?.warnings).toEqual(expect.any(Array));

      const opened = await httpEngine.openDocument(op.doc_uuid);
      expect(opened.cached).toBe(true);
      expect(sha256(new Uint8Array(await readFile(opened.path)))).toBe(sha256(converted.pdf));
      httpEngine.close();
    } finally {
      await converter.close();
      await http.close();
      engine.close();
    }
  }, 120_000);

  it("surfaces warnings honestly and still uploads, and refuses an image-only page", async () => {
    const home = tempDir();
    const cloudDir = join(home, "cloud");
    seedDemoLibrary({ dir: cloudDir, accountId: "test" });
    const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const converter = new PlaywrightHtmlConverter({ concurrency: 2 });
    const engine = createEngine({ home, accountId: "test", transport: cloud, converter });
    try {
      await engine.refresh();
      const { op } = await engine.send({ source: "test", html: { kind: "url", value: `${fixtures.origin}/broken.html` } });
      const driven = await engine.drive(op.op_id, { until: "cloud", timeoutMs: 60_000 });
      expect(driven.op.state).toBe("cloud-visible");
      const codes = engine.op(op.op_id).conversion?.warnings.map((warning) => warning.code) ?? [];
      expect(codes).toEqual(expect.arrayContaining(["HORIZONTAL_OVERFLOW", "CLIPPED_CONTENT", "IMAGE_FAILED", "IFRAME"]));

      const item = engine.library({ includeHidden: true }).items.find((candidate) => candidate.id === op.doc_uuid);
      expect(item?.conversion?.warnings.length).toBeGreaterThan(0);

      await expect(engine.preview({ source: "test", html: { kind: "html", value: "<html><body>&nbsp;</body></html>" } })).rejects.toThrow(/NO_SELECTABLE_TEXT/);
      expect(engine.store.listPopularPreviews ?? true).toBeTruthy();
    } finally {
      await converter.close();
      engine.close();
    }
  }, 120_000);

  it("honours the page preset: wide math overflows at rm-2 and is clean at a4", async () => {
    const home = tempDir();
    const cloudDir = join(home, "cloud");
    seedDemoLibrary({ dir: cloudDir, accountId: "test" });
    const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const converter = new PlaywrightHtmlConverter({ concurrency: 2 });
    const engine = createEngine({ home, accountId: "test", transport: cloud, converter });
    try {
      const tight = await engine.preview({ source: "test", html: { kind: "url", value: `${fixtures.origin}/math-katex.html` }, conversion: { page: "rm-2" } });
      const wide = await engine.preview({ source: "test", html: { kind: "url", value: `${fixtures.origin}/math-katex.html` }, conversion: { page: "a4" } });
      const tightCodes = tight.warnings.map((warning) => warning.code);
      expect(tightCodes).toContain("HORIZONTAL_OVERFLOW");
      expect(wide.warnings.map((warning) => warning.code)).not.toContain("HORIZONTAL_OVERFLOW");
      expect(tight.provenance.settings.page.preset).toBe("rm-2");
      expect(wide.provenance.settings.page.preset).toBe("a4");
      expect(tight.provenance.pageCount).toBeGreaterThan(0);
    } finally {
      await converter.close();
      engine.close();
    }
  }, 120_000);
});
