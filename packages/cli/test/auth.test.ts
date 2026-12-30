import { afterAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MacKeychainSecretStore, forgetCredentials, persistCredentials } from "@remarkable/engine";

const cliPath = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const distBuilt = existsSync(cliPath);
const homes: string[] = [];
const services: string[] = [];

const run = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, [cliPath, ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1;
      resolve({ code, stdout, stderr });
    });
  });

const freshHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), "remarkable-auth-"));
  homes.push(home);
  return home;
};

afterAll(async () => {
  const store = new MacKeychainSecretStore({ service: services[0] ?? "unused" });
  for (const service of services) {
    const scoped = new MacKeychainSecretStore({ service });
    await forgetCredentials(scoped).catch(() => undefined);
  }
  await store.probe().catch(() => undefined);
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!distBuilt || process.platform !== "darwin")("cli auth", () => {
  it("reads a keychain token without printing it, and marks the source", async () => {
    const service = `app.kydo.remarkable.test.${randomUUID()}`;
    services.push(service);
    const store = new MacKeychainSecretStore({ service });
    await persistCredentials(store, { deviceId: "device-from-keychain", deviceToken: "token-that-must-not-leak" });
    const home = freshHome();
    const result = await run(["auth", "status", "--mode", "http", "--json", "--home", home], { REMARKABLE_KEYCHAIN_SERVICE: service });
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as {
      deviceTokenConfigured: boolean;
      deviceTokenSource: string;
      deviceId: string;
      secrets: { backend: string; available: boolean; service: string };
    };
    expect(body.deviceTokenConfigured).toBe(true);
    expect(body.deviceTokenSource).toBe("keychain");
    expect(body.deviceId).toBe("device-from-keychain");
    expect(body.secrets.backend).toBe("macos-keychain");
    expect(body.secrets.service).toBe(service);
    expect(result.stdout).not.toContain("token-that-must-not-leak");
    expect(result.stderr).not.toContain("token-that-must-not-leak");
    await forgetCredentials(store);
  }, 30_000);

  it("keeps an environment token out of JSON unless asked", async () => {
    const home = freshHome();
    const result = await run(["auth", "status", "--mode", "http", "--json", "--home", home], {
      REMARKABLE_DEVICE_TOKEN: "env-token-secret-value",
      REMARKABLE_KEYCHAIN_SERVICE: `app.kydo.remarkable.empty.${randomUUID()}`,
    });
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as { deviceTokenConfigured: boolean; deviceTokenSource: string };
    expect(body.deviceTokenConfigured).toBe(true);
    expect(body.deviceTokenSource).toBe("env");
    expect(result.stdout).not.toContain("env-token-secret-value");
  }, 30_000);

  it("reports a missing token and points at login", async () => {
    const home = freshHome();
    const json = await run(["auth", "status", "--mode", "http", "--json", "--home", home], {
      REMARKABLE_KEYCHAIN_SERVICE: `app.kydo.remarkable.empty.${randomUUID()}`,
    });
    expect(json.code).toBe(0);
    const body = JSON.parse(json.stdout) as { deviceTokenConfigured: boolean; deviceTokenSource: string };
    expect(body.deviceTokenConfigured).toBe(false);
    expect(body.deviceTokenSource).toBe("none");
    const human = await run(["auth", "status", "--mode", "http", "--home", home], {
      REMARKABLE_KEYCHAIN_SERVICE: `app.kydo.remarkable.empty.${randomUUID()}`,
    });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("missing — run `remarkable auth login");
    // an unpaired app still opens and list is served from an empty cache, but the
    // reason is AUTH_REQUIRED everywhere it is reported
    const unpaired = await run(["sync", "--mode", "http", "--json", "--home", home], {
      REMARKABLE_KEYCHAIN_SERVICE: `app.kydo.remarkable.empty.${randomUUID()}`,
    });
    expect(unpaired.code).toBe(0);
    expect(unpaired.stdout).toContain("AUTH_REQUIRED");
    const status = await run(["status", "--mode", "http", "--json", "--home", home], {
      REMARKABLE_KEYCHAIN_SERVICE: `app.kydo.remarkable.empty.${randomUUID()}`,
    });
    expect((JSON.parse(status.stdout) as { status: { catalog: { lastError: string } } }).status.catalog.lastError).toContain("AUTH_REQUIRED");
  });
});
