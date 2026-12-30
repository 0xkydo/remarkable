import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
export const ROOT = resolve(here, "..");
export const FIXTURES = join(ROOT, "fixtures");
const KATEX_DIST = join(ROOT, "node_modules", "katex", "dist");

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".json": "application/json",
};

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export interface FixtureServer {
  origin: string;
  port: number;
  close: () => Promise<void>;
  requests: { path: string; at: number }[];
}

/**
 * Serves fixtures (and KaTeX from node_modules) over loopback so that
 * relative URLs, webfonts and JS behave exactly as they would on the web.
 */
export async function startFixtureServer(): Promise<FixtureServer> {
  const requests: { path: string; at: number }[] = [];

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response);
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    requests.push({ path: url.pathname, at: Date.now() });

    if (url.pathname === "/hang") {
      // Deliberately never answers: proves the conversion deadline, not networkidle.
      await sleep(30_000);
      response.end("late");
      return;
    }
    if (url.pathname === "/status/500") {
      response.writeHead(500, { "content-type": "text/html" });
      response.end("<h1>Server error</h1>");
      return;
    }
    if (url.pathname === "/redirect") {
      response.writeHead(302, { location: "/article.html" });
      response.end();
      return;
    }
    if (url.pathname === "/dynamic") {
      const body = await readFile(join(FIXTURES, "dynamic-page.html"));
      response.writeHead(200, { "content-type": CONTENT_TYPES[".html"], "cache-control": "no-store" });
      response.end(body);
      return;
    }
    if (url.pathname === "/slow-image.png") {
      await sleep(700);
      const body = await readFile(join(FIXTURES, "assets", "photo-lazy.png"));
      response.writeHead(200, { "content-type": "image/png" });
      response.end(body);
      return;
    }
    if (url.pathname === "/mixed-host") {
      const port = (server.address() as { port: number }).port;
      response.writeHead(200, { "content-type": CONTENT_TYPES[".html"] });
      response.end(`<!doctype html><html><head><meta charset="utf-8"><title>Mixed host</title></head><body>
        <h1>Mixed host page</h1>
        <p>The image below points at <code>localhost</code> while the page itself is served from <code>127.0.0.1</code>.</p>
        <img src="http://localhost:${port}/assets/photo-lazy.png" alt="cross-host image" width="400" height="250">
      </body></html>`);
      return;
    }

    let filePath: string;
    if (url.pathname.startsWith("/vendor/katex/")) {
      filePath = join(KATEX_DIST, normalize(url.pathname.slice("/vendor/katex/".length)));
    } else {
      const relative = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
      filePath = join(FIXTURES, relative);
      if (!filePath.startsWith(FIXTURES + sep) && filePath !== FIXTURES) {
        response.writeHead(403);
        response.end("outside fixtures");
        return;
      }
    }
    try {
      const info = await stat(filePath);
      if (!info.isFile()) throw new Error("not a file");
      const body = await readFile(filePath);
      response.writeHead(200, {
        "content-type": CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
        "content-length": body.byteLength,
      });
      response.end(body);
    } catch {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
    }
  }

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}

export function fixturePath(name: string): string {
  return join(FIXTURES, name);
}

/**
 * Finds a Python that can rasterize PDFs (pypdfium2 + Pillow + numpy).
 * Set HTML2PDF_PYTHON to override; otherwise the first candidate that can
 * import the modules wins, including this machine's shared toolchain venv.
 */
export function resolvePython(): string {
  const candidates = [
    process.env.HTML2PDF_PYTHON,
    "python3",
    join(homedir(), ".capy/work/toolchain/py/bin/python"),
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["-c", "import pypdfium2, PIL, numpy"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return "python3";
}
