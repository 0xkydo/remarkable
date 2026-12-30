import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BrowserManager } from "../src/browser.js";
import { createEngine } from "../src/engine.js";
import { PlaywrightHtmlConverter } from "../src/converter/playwright.js";
import { FixtureCloud } from "../src/transport/fixture.js";
import { seedDemoLibrary } from "../src/seed.js";
import { cleanupTempDirs, tempDir } from "./helpers.js";
import { isMissingBrowserError } from "../src/browser.js";

const HTML = `<!doctype html><html><head><title>Bootstrap proof</title><style>
body{font:16px/1.5 -apple-system,sans-serif;margin:0;padding:24px}
h1{font-size:28px;margin:0 0 12px}p{margin:0 0 10px}
</style></head><body><h1>Bootstrap proof</h1>
<p>This page exists so the engine has to download its own Chromium before it can be printed.</p>
<p>Text has to be selectable, so the page is rejected if the browser never arrives.</p></body></html>`;

afterAll(() => cleanupTempDirs());

describe("browser bootstrap, one real download", () => {
  it("refuses to convert, downloads into its own empty cache, then converts", async () => {
    const home = tempDir("remarkable-browser-install-");
    const browserDir = join(home, "browsers");
    const manager = new BrowserManager({ directory: browserDir, stateDirectory: home, systemFallback: false, pollMs: 250 });
    const cloudDir = join(home, "cloud");
    seedDemoLibrary({ dir: cloudDir, accountId: "test" });
    const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const engine = createEngine({
      home,
      transport: cloud,
      accountId: "test",
      browser: manager,
      converter: new PlaywrightHtmlConverter({ concurrency: 1, timeoutMs: 60_000, prepareBrowser: () => manager.applyEnvironment() }),
    });
    try {
      expect(engine.browserStatus().phase).toBe("missing");
      await expect(engine.preview({ source: "cli", html: { kind: "html", value: HTML } })).rejects.toSatisfy((error: unknown) => isMissingBrowserError(error));
      expect(existsSync(browserDir)).toBe(false);

      const started = Date.now();
      const installed = await manager.install();
      const seconds = (Date.now() - started) / 1000;
      expect(installed.installed).toBe(true);
      expect(installed.source).toBe("app");
      expect(installed.executablePath?.startsWith(browserDir)).toBe(true);
      expect(installed.bytesOnDisk).toBeGreaterThan(50 * 1024 * 1024);
      process.stdout.write(`\n  downloaded ${Math.round(installed.bytesOnDisk / (1024 * 1024))} MB in ${seconds.toFixed(1)} s\n`);

      const preview = await engine.preview({ source: "cli", html: { kind: "html", value: HTML } });
      expect(preview.pageCount).toBeGreaterThanOrEqual(1);
      expect(preview.provenance.converter).toBe("playwright-chromium");
      expect(preview.provenance.warnings.filter((warning) => warning.severity === "error")).toHaveLength(0);
      expect(engine.browserStatus().phase).toBe("ready");
    } finally {
      await engine.closeAsync();
      cloud.close();
    }
  }, 900_000);
});
