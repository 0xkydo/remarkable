#!/usr/bin/env node
/**
 * Capture a real render of the running app.
 *
 * Starts the local engine in fixture mode against a scratch data directory,
 * serves the production UI build, drives the UI in Chromium, and writes
 * screenshots. Nothing is stubbed: the list, the badges and the PDF pages all
 * come from the engine over its local HTTP API.
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.argv[2] ?? join(root, "screenshots");
const home = process.argv[3] ?? join(root, "..", "app-foundation-demo");
const enginePort = 7791;
const appPort = 5274;

mkdirSync(outDir, { recursive: true });
rmSync(home, { recursive: true, force: true });
mkdirSync(home, { recursive: true });

const run = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], ...options });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`${command} exited ${code}`))));
  });

const waitFor = async (url, timeoutMs = 20000) => {
  const started = Date.now();
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
};

await run(process.execPath, [join(root, "packages/cli/dist/main.js"), "fixture", "seed", "--demo", "--home", home]);

const engine = spawn(process.execPath, [join(root, "packages/cli/dist/main.js"), "serve", "--port", String(enginePort), "--home", home], {
  cwd: root,
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, REMARKABLE_FIXTURE_DEVICE_DELAY_MS: "5000" },
});

const preview = spawn(join(root, "node_modules/.bin/vite"), ["preview", "--port", String(appPort), "--strictPort", "--host", "127.0.0.1"], {
  cwd: join(root, "packages/app"),
  stdio: ["ignore", "pipe", "inherit"],
});

let browser;
try {
  await waitFor(`http://127.0.0.1:${enginePort}/api/health`);
  await waitFor(`http://127.0.0.1:${appPort}/`);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, colorScheme: "dark" });
  page.on("console", (message) => {
    if (message.type() === "error") process.stderr.write(`[app] ${message.text()}\n`);
  });
  page.on("pageerror", (error) => process.stderr.write(`[app error] ${error.message}\n`));
  page.on("response", (response) => {
    if (response.url().includes("/api/device/") || response.url().includes("/api/ops/")) {
      process.stderr.write(`[api] ${response.status()} ${response.request().method()} ${response.url()}\n`);
    }
  });
  await page.addInitScript((url) => {
    window.__REMARKABLE_ENGINE__ = { url };
  }, `http://127.0.0.1:${enginePort}`);
  await page.goto(`http://127.0.0.1:${appPort}/`);
  await page.waitForSelector(".list-row", { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll(".list-row").length >= 8, undefined, { timeout: 20000 });

  await page.waitForSelector(".reader-page img", { timeout: 20000 }).catch(() => undefined);
  await page.waitForTimeout(500);
  const loadedAt = Date.now();
  await page.screenshot({ path: join(outDir, "library.png") });

  const secondPaper = page.locator(".list-row", { hasText: "Honest progress" }).first();
  await secondPaper.click();
  await page.waitForSelector(".reader-page img", { timeout: 20000 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(outDir, "reading-pane.png") });

  const samplePdf = join(home, "renders-incoming.pdf");
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, ["-e", `
    const { buildTextPdf } = require(${JSON.stringify(join(root, "packages/protocol/dist/index.js"))});
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(samplePdf)}, buildTextPdf({
      title: "Dropped from Finder",
      pages: [{ heading: "Dropped from Finder", lines: [
        "This PDF entered the app through the same pipeline as a CLI send.",
        "The list shows it as Local immediately, then walks the same upload stages.",
      ] }],
    }));
  `]);
  await page.setInputFiles('input[type="file"]', samplePdf);
  await page.waitForSelector('.list-row:has-text("renders-incoming")', { timeout: 15000 });
  await page.locator(".list-row", { hasText: "renders-incoming" }).first().click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(outDir, "added-local.png") });

  const badgeOf = (name) =>
    page
      .locator(".list-row", { hasText: name })
      .first()
      .locator(".badge")
      .textContent();

  await page.waitForFunction(
    (name) => {
      const row = [...document.querySelectorAll(".list-row")].find((candidate) => candidate.textContent?.includes(name));
      const badge = row?.querySelector(".badge")?.textContent?.trim() ?? "";
      return badge === "Tablet synced" || badge === "On device";
    },
    "renders-incoming",
    { timeout: 25000 },
  );
  const deviceButtons = page.locator('.reader-actions button:has-text("Open on tablet")');
  process.stderr.write(`button count: ${await deviceButtons.count()}, selected: ${await page.locator(".reader-head h2").textContent()}\n`);
  await deviceButtons.first().click();
  process.stderr.write(`clicked open-on-tablet\n`);
  await page.waitForFunction(
    (name) => {
      const row = [...document.querySelectorAll(".list-row")].find((candidate) => candidate.textContent?.includes(name));
      return row?.querySelector(".badge")?.textContent?.trim() === "On device";
    },
    "renders-incoming",
    { timeout: 25000 },
  );
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, "device-verified.png") });
  process.stderr.write(`badge before device proof: ${await badgeOf("renders-incoming")}\n`);

  const report = {
    capturedAt: new Date().toISOString(),
    engineUrl: `http://127.0.0.1:${enginePort}`,
    appUrl: `http://127.0.0.1:${appPort}`,
    screenshots: ["library.png", "reading-pane.png", "added-local.png", "device-verified.png"],
    renderMs: Date.now() - loadedAt,
    rowsVisible: await page.locator(".list-row").count(),
  };
  writeFileSync(join(outDir, "capture.json"), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} finally {
  if (browser !== undefined) await browser.close();
  engine.kill("SIGTERM");
  preview.kill("SIGTERM");
}
