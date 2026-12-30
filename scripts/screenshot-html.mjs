#!/usr/bin/env node
/**
 * Capture the integrated HTML flow: convert a page in the app, inspect the
 * warnings and the rendered preview, then send it through the ordinary journal.
 *
 * Serves the converter fixtures over loopback (so relative assets and KaTeX load
 * like they would on the real web), starts the engine with the real Playwright
 * converter, serves the production UI build, and drives Chromium.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.argv[2] ?? join(root, "screenshots");
const home = process.argv[3] ?? join(root, "..", "app-foundation-demo-html");
const enginePort = 7792;
const appPort = 5275;
const fixturePort = 7803;
const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".woff": "font/woff", ".woff2": "font/woff2" };

mkdirSync(outDir, { recursive: true });
rmSync(home, { recursive: true, force: true });
mkdirSync(home, { recursive: true });

const fixtureServer = createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
  const file = pathname.startsWith("/vendor/katex/")
    ? resolve(root, "node_modules/.pnpm/katex@0.16.47/node_modules/katex/dist", pathname.slice("/vendor/katex/".length))
    : join(root, "packages/convert/fixtures", normalize(pathname).replace(/^\/+/, ""));
  try {
    const body = readFileSync(file);
    response.writeHead(200, { "content-type": types[extname(file).toLowerCase()] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end("not found");
  }
});
await new Promise((done) => fixtureServer.listen(fixturePort, "127.0.0.1", done));

const run = (command, args) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolvePromise(stdout) : reject(new Error(`${command} exited ${code}`))));
  });

const waitFor = async (url, timeoutMs = 30000) => {
  const started = Date.now();
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${url}`);
    await new Promise((done) => setTimeout(done, 150));
  }
};

await run(process.execPath, [join(root, "packages/cli/dist/main.js"), "fixture", "seed", "--demo", "--home", home]);
const engine = spawn(process.execPath, [join(root, "packages/cli/dist/main.js"), "serve", "--port", String(enginePort), "--home", home], {
  cwd: root,
  stdio: ["ignore", "pipe", "inherit"],
  env: {
    ...process.env,
    REMARKABLE_BROWSER_DIR: join(home, "browsers"),
    // pretend the machine has no Playwright cache, so the first-run state is real
    REMARKABLE_BROWSER_SYSTEM_FALLBACK: "0",
  },
});
const preview = spawn(join(root, "node_modules/.bin/vite"), ["preview", "--port", String(appPort), "--strictPort", "--host", "127.0.0.1"], { cwd: join(root, "packages/app"), stdio: ["ignore", "pipe", "inherit"] });

let browser;
try {
  await waitFor(`http://127.0.0.1:${enginePort}/api/health`);
  await waitFor(`http://127.0.0.1:${appPort}/`);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, colorScheme: "dark" });
  page.on("pageerror", (error) => process.stderr.write(`[app error] ${error.message}\n`));
  await page.addInitScript((url) => {
    window.__REMARKABLE_ENGINE__ = { url };
  }, `http://127.0.0.1:${enginePort}`);
  await page.goto(`http://127.0.0.1:${appPort}/`);
  await page.waitForSelector(".list-row", { timeout: 20000 });

  // 1. first run: the dialog asks for the one-time browser download
  await page.getByRole("button", { name: "Add HTML" }).click();
  await page.waitForSelector(".modal");
  await page.waitForSelector(".browser-setup", { timeout: 10000 });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(outDir, "html-browser-setup.png") });
  await page.getByRole("button", { name: /Download Chromium/ }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, "html-browser-downloading.png") });
  await page.waitForSelector(".browser-setup", { state: "detached", timeout: 300000 });
  await page.waitForTimeout(300);

  // 2. a converted page: Send is primary, warnings carry their impact
  await page.fill(".modal .field input", `http://127.0.0.1:${fixturePort}/broken.html`);
  await page.getByRole("button", { name: /^Convert/ }).click();
  await page.waitForSelector(".preview-block", { timeout: 60000 });
  await page.waitForSelector(".preview-page img", { timeout: 30000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, "html-preview-warnings.png") });

  await page.getByRole("button", { name: /^Send to/ }).click();
  await page.waitForSelector(".modal", { state: "detached", timeout: 60000 });
  await page.waitForSelector('.list-row:has-text("Deliberately Broken Page")', { timeout: 30000 });
  // one live operation status: the toast should name the destination and the
  // evidence the row shows, not a stale "uploading"
  await page.waitForSelector(".toast", { timeout: 20000 });
  await page.waitForFunction(() => {
    const toast = document.querySelector(".toast");
    return toast !== null && /tablet synced|waiting for the tablet|in the cloud|verified/.test(toast.textContent ?? "");
  }, { timeout: 30000 });
  const toastText = await page.textContent(".toast");
  await page.screenshot({ path: join(outDir, "html-sent.png") });

  await page.getByRole("button", { name: "Add HTML" }).click();
  await page.waitForSelector(".modal");
  await page.fill(".modal .field input", `http://127.0.0.1:${fixturePort}/math-katex.html`);
  await page.getByRole("button", { name: /^Convert/ }).click();
  await page.waitForSelector(".preview-block", { timeout: 60000 });
  await page.waitForSelector(".warning-list, .verdict-ok", { timeout: 30000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, "html-preview-math-rm2.png") });

  const report = {
    capturedAt: new Date().toISOString(),
    engineUrl: `http://127.0.0.1:${enginePort}`,
    fixtureOrigin: `http://127.0.0.1:${fixturePort}`,
    toast: toastText,
    screenshots: ["html-browser-setup.png", "html-browser-downloading.png", "html-preview-warnings.png", "html-sent.png", "html-preview-math-rm2.png"],
  };
  writeFileSync(join(outDir, "capture.json"), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} finally {
  if (browser !== undefined) await browser.close();
  engine.kill("SIGTERM");
  preview.kill("SIGTERM");
  fixtureServer.closeAllConnections?.();
  fixtureServer.close();
}
