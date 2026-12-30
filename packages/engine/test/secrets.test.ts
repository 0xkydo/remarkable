import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  MacKeychainSecretStore,
  MemorySecretStore,
  NullSecretStore,
  describeSecret,
  forgetCredentials,
  loadCredentials,
  persistCredentials,
  type SecurityRunner,
} from "../src/secrets.js";

const cleaner: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const fn of cleaner.reverse()) await fn();
});

describe("secret stores", () => {
  it("keeps the memory store's contract: set, get, delete, empty refusal", async () => {
    const store = new MemorySecretStore();
    expect(await store.get("device-token")).toBeNull();
    await store.set("device-token", "token-value");
    expect(await store.get("device-token")).toBe("token-value");
    expect(await store.delete("device-token")).toBe(true);
    expect(await store.get("device-token")).toBeNull();
    expect(await store.delete("device-token")).toBe(false);
    await expect(store.set("device-token", "")).rejects.toThrow(/empty secret/);
  });

  it("prefers the environment token over the store and reports only its source", async () => {
    const store = new MemorySecretStore({ "device-id": "keychain-device", "device-token": "keychain-token" });
    const fromEnv = await loadCredentials(store, { REMARKABLE_DEVICE_TOKEN: "env-token", REMARKABLE_DEVICE_ID: "env-device" });
    expect(fromEnv.source).toBe("env");
    expect(fromEnv.deviceToken).toBe("env-token");
    expect(fromEnv.deviceId).toBe("env-device");

    const fromStore = await loadCredentials(store, {});
    expect(fromStore.source).toBe("keychain");
    expect(fromStore.deviceToken).toBe("keychain-token");
    expect(fromStore.deviceId).toBe("keychain-device");

    const none = await loadCredentials(new MemorySecretStore(), {});
    expect(none.source).toBe("none");
    expect(none.deviceToken).toBeNull();
    expect(describeSecret(none.deviceToken)).toBe("missing");
    expect(describeSecret("abcdefghij")).toBe("set (10 chars)");
  });

  it("persists and forgets both credentials together", async () => {
    const store = new MemorySecretStore();
    await persistCredentials(store, { deviceId: "device-1", deviceToken: "token-1" });
    expect(await store.get("device-id")).toBe("device-1");
    expect(await forgetCredentials(store)).toEqual({ deviceId: true, deviceToken: true });
    expect(await store.get("device-token")).toBeNull();
  });

  it("refuses to pretend when there is no store", async () => {
    const store = new NullSecretStore("no keychain here");
    expect((await store.probe()).available).toBe(false);
    expect(await store.get("device-token")).toBeNull();
    await expect(store.set("device-token", "x")).rejects.toThrow(/no keychain here/);
  });

  it("turns a locked or missing keychain into a readable failure instead of a crash", async () => {
    const locked: SecurityRunner = async (args) =>
      args[0] === "show-keychain-info"
        ? { code: 51, stdout: "", stderr: "security: SecKeychainCopyDefault: User interaction is not allowed." }
        : { code: 51, stdout: "", stderr: "security: SecKeychainSearchCopyNext: User interaction is not allowed." };
    const store = new MacKeychainSecretStore({ service: `app.kydo.remarkable.test.${randomUUID()}`, runner: locked });
    expect((await store.probe()).available).toBe(false);
    expect(await store.get("device-token")).toBeNull();
    await expect(store.set("device-token", "x")).rejects.toThrow(/User interaction is not allowed|could not be written/);

    const notFound: SecurityRunner = async () => ({ code: 44, stdout: "", stderr: "security: could not be found" });
    const missing = new MacKeychainSecretStore({ service: "unused", runner: notFound });
    expect(await missing.get("device-token")).toBeNull();
    expect(await missing.delete("device-token")).toBe(false);

    const broken: SecurityRunner = async () => ({ code: 127, stdout: "", stderr: "" });
    const unreadable = new MacKeychainSecretStore({ service: "unused", runner: broken });
    expect(await unreadable.get("device-token")).toBeNull();
    expect((await unreadable.probe()).available).toBe(false);
    await expect(unreadable.set("device-token", "x")).rejects.toThrow(/security exited with 127/);
  });

  it.runIf(process.platform === "darwin")("writes, updates, reads and removes a disposable keychain entry", async () => {
    const service = `app.kydo.remarkable.test.${randomUUID()}`;
    const store = new MacKeychainSecretStore({ service });
    cleaner.push(async () => {
      await store.delete("device-token").catch(() => false);
      await store.delete("device-id").catch(() => false);
    });
    expect((await store.probe()).available).toBe(true);

    expect(await store.get("device-token")).toBeNull();
    await store.set("device-token", "first-value");
    expect(await store.get("device-token")).toBe("first-value");
    expect(await store.get("device-id")).toBeNull();

    await store.set("device-token", "second-value");
    expect(await store.get("device-token")).toBe("second-value");

    await store.set("device-id", "device-abc");
    await persistCredentials(store, { deviceId: "device-abc", deviceToken: "third-value" });
    const credentials = await loadCredentials(store, {});
    expect(credentials).toMatchObject({ source: "keychain", deviceId: "device-abc", deviceToken: "third-value" });

    expect(await store.delete("device-token")).toBe(true);
    expect(await store.get("device-token")).toBeNull();
    expect(await store.get("device-id")).toBe("device-abc");
    expect(await forgetCredentials(store)).toEqual({ deviceId: true, deviceToken: false });
    expect(await store.get("device-id")).toBeNull();

    // the service leaves nothing behind
    const probe = await store.get("device-token");
    expect(probe).toBeNull();
  }, 30_000);
});
