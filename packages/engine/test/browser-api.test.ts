import { existsSync } from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BrowserManager } from "../src/browser.js";
import { createEngine, type Engine } from "../src/engine.js";
import { isConverterModuleLoaded } from "../src/converter/playwright.js";
import { createEngineServer, type RunningServer } from "../src/server.js";
import { FixtureCloud } from "../src/transport/fixture.js";
import { seedDemoLibrary } from "../src/seed.js";
import { cleanupTempDirs, samplePdfPath, tempDir } from "./helpers.js";

const closers: Array<() => Promise<void> | void> = [];

afterAll(async () => {
  for (const close of closers.reverse()) await close();
  cleanupTempDirs();
});

function fakeBrowser(directory: string): string {
  const platform = process.platform === "darwin" ? "chrome-headless-shell-mac-arm64" : "chrome-headless-shell-linux64";
  const binary = join(directory, "chromium_headless_shell-1260", platform, process.platform === "darwin" ? "chrome-headless-shell" : "headless_shell");
  mkdirSync(join(binary, ".."), { recursive: true });
  writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return binary;
}

function makeEngine(options: { browser?: BrowserManager; realConverter?: boolean } = {}): { engine: Engine; home: string } {
  const home = tempDir("remarkable-browser-api-");
  const cloudDir = join(home, "cloud");
  seedDemoLibrary({ dir: cloudDir, accountId: "test" });
  const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
  const engine = createEngine({
    home,
    transport: cloud,
    accountId: "test",
    ...(options.browser === undefined ? {} : { browser: options.browser }),
    ...(options.realConverter === true
      ? {}
      : { converter: { name: "trivial", convert: async () => { throw new Error("not used"); }, stats: () => ({ queued: 0, running: 0, completed: 0, failed: 0 }) } }),
  });
  closers.push(async () => {
    engine.close();
    cloud.close();
  });
  return { engine, home };
}

async function startServer(engine: Engine): Promise<RunningServer> {
  const running = await createEngineServer({ port: 0, engine });
  closers.push(() => running.close());
  return running;
}

describe("browser API", () => {
  it("reports a missing browser, starts the download, and reports progress until it is ready", async () => {
    const home = tempDir("remarkable-browser-api-");
    let finish: (() => void) | null = null;
    const manager = new BrowserManager({
      directory: join(home, "browsers"),
      stateDirectory: home,
      systemDirectory: join(home, "no-system-cache"),
      pollMs: 20,
      installer: async ({ directory }) => {
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, "chromium_headless_shell-1260.download"), "x".repeat(1024));
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        fakeBrowser(directory);
      },
    });
    const { engine } = makeEngine({ browser: manager });
    const running = await startServer(engine);

    const before = (await (await fetch(`${running.url}/api/browser`)).json()) as { browser: { phase: string; installed: boolean } };
    expect(before.browser.phase).toBe("missing");
    expect(before.browser.installed).toBe(false);

    const started = await fetch(`${running.url}/api/browser/install`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(started.status).toBe(202);
    const startedBody = (await started.json()) as { browser: { phase: string } };
    expect(startedBody.browser.phase).toBe("installing");

    finish?.();
    let status = startedBody as { browser: { phase: string; installed: boolean; source: string } };
    for (let attempt = 0; attempt < 50; attempt += 1) {
      status = (await (await fetch(`${running.url}/api/browser`)).json()) as { browser: { phase: string; installed: boolean; source: string } };
      if (status.browser.installed) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    expect(status.browser.installed).toBe(true);
    expect(status.browser.source).toBe("app");
  });

  it("downloads nothing until a conversion actually needs a browser", async () => {
    const home = tempDir("remarkable-browser-idle-");
    const browserDir = join(home, "browsers");
    const { engine } = makeEngine({ realConverter: true });
    const before = engine.browserStatus();
    const loaded = isConverterModuleLoaded();
    const pdf = samplePdfPath(home, "Plain PDF, no browser");
    await engine.send({ source: "cli", filePath: pdf });
    expect(isConverterModuleLoaded()).toBe(loaded);
    expect(existsSync(browserDir)).toBe(false);
    const after = engine.browserStatus();
    expect(after.source).toBe(before.source);
    expect(after.phase).toBe(before.phase);
    expect(after.bytesOnDisk).toBe(0);
  });
});
