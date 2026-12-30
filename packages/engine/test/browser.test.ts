import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BrowserManager, isMissingBrowserError } from "../src/browser.js";
import { EngineError } from "../src/errors.js";

const homes: string[] = [];
const makeHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), "remarkable-browser-"));
  homes.push(home);
  return home;
};

/** Creates the layout a real install produces, so tests never download twice. */
function fakeInstall(directory: string, revision = "1260"): string {
  const platform = process.platform === "darwin" ? "chrome-headless-shell-mac-arm64" : "chrome-headless-shell-linux64";
  const binary = join(directory, `chromium_headless_shell-${revision}`, platform, process.platform === "darwin" ? "chrome-headless-shell" : "headless_shell");
  mkdirSync(join(binary, ".."), { recursive: true });
  writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return binary;
}

afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe("browser bootstrap", () => {
  it("reports a missing browser without starting anything", () => {
    const home = makeHome();
    const manager = new BrowserManager({ directory: join(home, "browsers"), systemDirectory: join(home, "no-system-cache") });
    const status = manager.status();
    expect(status.phase).toBe("missing");
    expect(status.installed).toBe(false);
    expect(status.executablePath).toBeNull();
    expect(status.progress).toBeNull();
    expect(manager.executablePath()).toBeNull();
  });

  it("finds an installed headless shell and points Playwright at the app directory", () => {
    const home = makeHome();
    const directory = join(home, "browsers");
    const binary = fakeInstall(directory);
    const manager = new BrowserManager({ directory, systemDirectory: join(home, "no-system-cache") });
    expect(manager.status().phase).toBe("ready");
    expect(manager.status().source).toBe("app");
    expect(manager.executablePath()).toBe(binary);
    const env: NodeJS.ProcessEnv = {};
    manager.applyEnvironment(env);
    expect(env["PLAYWRIGHT_BROWSERS_PATH"]).toBe(directory);
  });

  it("installs once, joins concurrent callers and reports progress while it runs", async () => {
    const home = makeHome();
    const directory = join(home, "browsers");
    let calls = 0;
    let release: (() => void) | null = null;
    const manager = new BrowserManager({
      directory,
      systemDirectory: join(home, "no-system-cache"),
      pollMs: 20,
      installer: async ({ directory: target }) => {
        calls += 1;
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "chromium_headless_shell-1260.download"), "x".repeat(2048));
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        rmSync(join(target, "chromium_headless_shell-1260.download"), { force: true });
        fakeInstall(target);
      },
    });

    const first = manager.install();
    const second = manager.install();
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    expect(calls).toBe(1);
    const during = manager.status();
    expect(during.phase).toBe("installing");
    expect(during.progress?.bytes).toBeGreaterThan(0);
    expect(during.progress?.fraction).toBeGreaterThan(0);
    release?.();
    const [a, b] = await Promise.all([first, second]);
    expect(a.installed).toBe(true);
    expect(b.installed).toBe(true);
    expect(a.attempts).toBe(1);
    expect(manager.status().phase).toBe("ready");
    expect(calls).toBe(1);
  });

  it("records a failed install, keeps the reason, and retries on request", async () => {
    const home = makeHome();
    const directory = join(home, "browsers");
    let attempts = 0;
    const manager = new BrowserManager({
      directory,
      systemDirectory: join(home, "no-system-cache"),
      installer: async ({ directory: target }) => {
        attempts += 1;
        if (attempts === 1) {
          throw new EngineError("BROWSER_INSTALL_FAILED", "the browser installer exited with code 1 — the download could not reach the network; try again when you are online", {
            retryable: true,
          });
        }
        fakeInstall(target);
      },
    });

    await expect(manager.install()).rejects.toThrow(/could not reach the network/);
    const failed = manager.status();
    expect(failed.phase).toBe("failed");
    expect(failed.error?.retryable).toBe(true);
    expect(failed.error?.message).toMatch(/online/);
    expect(failed.bytesOnDisk).toBe(0);

    const persisted = JSON.parse(readFileSync(join(home, "browser-state.json"), "utf8")) as { phase: string; error: { message: string } };
    expect(persisted.phase).toBe("failed");
    expect(persisted.error.message).toMatch(/online/);

    // a fresh manager (app restart) still shows the failure and can retry
    const restarted = new BrowserManager({
      directory,
      systemDirectory: join(home, "no-system-cache"),
      installer: async ({ directory: target }) => {
        fakeInstall(target);
      },
    });
    expect(restarted.status().phase).toBe("failed");
    const recovered = await restarted.install();
    expect(recovered.installed).toBe(true);
    expect(new BrowserManager({ directory, systemDirectory: join(home, "no-system-cache") }).status().phase).toBe("ready");
  });

  it("joins an install another process already started instead of downloading twice", async () => {
    const home = makeHome();
    const directory = join(home, "browsers");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(home, "browser-install.lock"), JSON.stringify({ pid: process.pid, startedAt: Date.now() }), "utf8");
    let calls = 0;
    const manager = new BrowserManager({
      directory,
      systemDirectory: join(home, "no-system-cache"),
      pollMs: 20,
      installer: async () => {
        calls += 1;
      },
    });
    expect(manager.status().phase).toBe("installing");
    // once the other process finishes, waitForInstalled picks the browser up
    setTimeout(() => {
      rmSync(join(home, "browser-install.lock"), { force: true });
      fakeInstall(directory);
    }, 60);
    const status = await manager.waitForInstalled(2000);
    expect(status.installed).toBe(true);
    expect(calls).toBe(0);
  });

  it("treats a dead process's lock as stale", () => {
    const home = makeHome();
    const directory = join(home, "browsers");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(home, "browser-install.lock"), JSON.stringify({ pid: 999_999, startedAt: Date.now() }), "utf8");
    const manager = new BrowserManager({ directory, systemDirectory: join(home, "no-system-cache") });
    expect(manager.status().phase).toBe("missing");
    expect(() => readFileSync(join(home, "browser-install.lock"))).toThrow();
  });

  it("recognises the launch error Playwright raises when the browser is absent", () => {
    const missing = new EngineError("BROWSER_MISSING", "needs its Chromium download", { details: { code: "BROWSER_MISSING" } });
    expect(isMissingBrowserError(missing)).toBe(true);
    expect(isMissingBrowserError(new Error("browserType.launch: Executable doesn't exist at /x/chrome-headless-shell"))).toBe(true);
    expect(isMissingBrowserError(new Error("TIMEOUT: navigation timed out"))).toBe(false);
  });
});
