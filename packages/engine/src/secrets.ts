import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { EngineError } from "./errors.js";

/**
 * Where a device token lives.
 *
 * The normal path is the macOS Keychain: one generic-password item per credential
 * under a service name the app owns. `REMARKABLE_DEVICE_TOKEN` stays as an
 * override for CI, containers and headless runs; the keychain is what a person
 * gets after pairing, so no token has to sit in a shell profile or a config file.
 *
 * A token is never logged, printed in JSON, or reported in an error: callers see
 * {@link SecretStore.describe} (backend, availability) and `has()`, not values.
 */

export type SecretName = "device-id" | "device-token";

export interface SecretStoreInfo {
  backend: "macos-keychain" | "memory" | "none";
  available: boolean;
  service: string;
  detail: string | null;
}

export interface SecretStore {
  readonly backend: SecretStoreInfo["backend"];
  /** Best guess without touching the keychain (safe to call in a render path). */
  describe(): SecretStoreInfo;
  /** Checks availability for real; this is what `auth status` reports. */
  probe(): Promise<SecretStoreInfo>;
  get(name: SecretName): Promise<string | null>;
  set(name: SecretName, value: string): Promise<void>;
  delete(name: SecretName): Promise<boolean>;
}

export const DEFAULT_KEYCHAIN_SERVICE = "app.kydo.remarkable";

const run = promisify(execFile);

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type SecurityRunner = (args: string[]) => Promise<RunResult>;

const runSecurity: SecurityRunner = async (args) => {
  try {
    const { stdout, stderr } = await run("/usr/bin/security", args, { encoding: "utf8" });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return { code: typeof failed.code === "number" ? failed.code : 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? failed.message ?? "" };
  }
};

/**
 * macOS Keychain through the platform `security` tool: no linked Security
 * framework, no helper process, and the item is visible in Keychain Access as
 * `app.kydo.remarkable`, so a person can inspect or revoke it themselves.
 */
export class MacKeychainSecretStore implements SecretStore {
  readonly backend = "macos-keychain" as const;
  readonly service: string;
  readonly #runner: SecurityRunner;
  readonly #accountPrefix: string;
  #available: boolean | null = null;
  #detail: string | null = null;

  constructor(options: { service?: string; runner?: SecurityRunner; accountPrefix?: string } = {}) {
    this.service = options.service ?? process.env["REMARKABLE_KEYCHAIN_SERVICE"] ?? DEFAULT_KEYCHAIN_SERVICE;
    this.#runner = options.runner ?? runSecurity;
    this.#accountPrefix = options.accountPrefix ?? "";
  }

  describe(): SecretStoreInfo {
    return {
      backend: this.backend,
      available: this.#available ?? process.platform === "darwin",
      service: this.service,
      detail: this.#detail ?? (this.#available === null ? "not probed yet" : null),
    };
  }

  async probe(): Promise<SecretStoreInfo> {
    await this.#probe();
    return { ...this.describe(), available: this.#available ?? false };
  }

  async #probe(): Promise<boolean> {
    if (this.#available !== null) return this.#available;
    if (process.platform !== "darwin") {
      this.#available = false;
      this.#detail = "the macOS Keychain is only available on macOS";
      return false;
    }
    const result = await this.#runner(["show-keychain-info"]);
    // exit 0 means the default keychain is unlocked and readable; anything else
    // (51 = locked / no interaction allowed is the common one) is unavailable
    const usable = result.code === 0;
    this.#available = usable;
    this.#detail = usable ? null : firstLine(result.stderr) || `security exited with ${result.code}`;
    return usable;
  }

  async get(name: SecretName): Promise<string | null> {
    if (!(await this.#probe())) return null;
    const result = await this.#runner(["find-generic-password", "-s", this.service, "-a", this.#account(name), "-w"]);
    if (result.code === 44) return null;
    if (result.code !== 0) {
      const detail = firstLine(result.stderr);
      if (/user interaction is not allowed|could not be found/i.test(detail)) {
        this.#detail = detail;
        return null;
      }
      throw new EngineError("SECRETS_UNAVAILABLE", `the keychain entry could not be read: ${detail === "" ? `security exited with ${result.code}` : detail}`);
    }
    const value = result.stdout.replace(/\n$/, "");
    return value === "" ? null : value;
  }

  async set(name: SecretName, value: string): Promise<void> {
    if (!(await this.#probe())) throw new EngineError("SECRETS_UNAVAILABLE", this.#detail ?? "the macOS Keychain is not available");
    if (value === "") throw new EngineError("INVALID_INPUT", "refusing to store an empty secret");
    const result = await this.#runner(["add-generic-password", "-s", this.service, "-a", this.#account(name), "-w", value, "-U"]);
    if (result.code !== 0) {
      throw new EngineError("SECRETS_UNAVAILABLE", `the keychain entry could not be written: ${firstLine(result.stderr) || `security exited with ${result.code}`}`);
    }
    this.#available = true;
    this.#detail = null;
  }

  async delete(name: SecretName): Promise<boolean> {
    if (!(await this.#probe())) return false;
    const result = await this.#runner(["delete-generic-password", "-s", this.service, "-a", this.#account(name)]);
    return result.code === 0;
  }

  #account(name: SecretName): string {
    return `${this.#accountPrefix}${name}`;
  }
}

/** In-memory store for tests and for headless runs that must not touch a keychain. */
export class MemorySecretStore implements SecretStore {
  readonly backend = "memory" as const;
  readonly #values = new Map<SecretName, string>();

  constructor(initial: Partial<Record<SecretName, string>> = {}) {
    for (const [name, value] of Object.entries(initial)) if (value !== undefined) this.#values.set(name as SecretName, value);
  }

  describe(): SecretStoreInfo {
    return { backend: this.backend, available: true, service: "memory", detail: "not persisted" };
  }

  async probe(): Promise<SecretStoreInfo> {
    return this.describe();
  }

  async get(name: SecretName): Promise<string | null> {
    return this.#values.get(name) ?? null;
  }

  async set(name: SecretName, value: string): Promise<void> {
    if (value === "") throw new EngineError("INVALID_INPUT", "refusing to store an empty secret");
    this.#values.set(name, value);
  }

  async delete(name: SecretName): Promise<boolean> {
    return this.#values.delete(name);
  }
}

export class NullSecretStore implements SecretStore {
  readonly backend = "none" as const;
  readonly reason: string;

  constructor(reason = "no secret store on this platform") {
    this.reason = reason;
  }

  describe(): SecretStoreInfo {
    return { backend: this.backend, available: false, service: "", detail: this.reason };
  }

  async probe(): Promise<SecretStoreInfo> {
    return this.describe();
  }

  async get(): Promise<string | null> {
    return null;
  }

  async set(): Promise<void> {
    throw new EngineError("SECRETS_UNAVAILABLE", this.reason);
  }

  async delete(): Promise<boolean> {
    return false;
  }
}

/** The store this platform gets by default: Keychain on macOS, memory elsewhere. */
export function resolveSecretStore(env: NodeJS.ProcessEnv = process.env): SecretStore {
  if (env["REMARKABLE_SECRETS"] === "memory") return new MemorySecretStore();
  if (process.platform === "darwin") return new MacKeychainSecretStore();
  return new NullSecretStore(`credentials are not persisted on ${process.platform}; set REMARKABLE_DEVICE_TOKEN`);
}

export interface ResolvedCredentials {
  deviceId: string | null;
  deviceToken: string | null;
  /** where the token came from, for `auth status` — never the token itself */
  source: "env" | "keychain" | "none";
  store: SecretStoreInfo;
}

/**
 * Env first (explicit override), then the store. Only the presence of a token is
 * reported; the value stays in this object and goes straight into the transport.
 */
export async function loadCredentials(store: SecretStore, env: NodeJS.ProcessEnv = process.env): Promise<ResolvedCredentials> {
  const envToken = env["REMARKABLE_DEVICE_TOKEN"];
  const envDeviceId = env["REMARKABLE_DEVICE_ID"];
  if (envToken !== undefined && envToken !== "") {
    return {
      deviceId: envDeviceId !== undefined && envDeviceId !== "" ? envDeviceId : (await store.get("device-id").catch(() => null)),
      deviceToken: envToken,
      source: "env",
      store: store.describe(),
    };
  }
  const deviceId = envDeviceId !== undefined && envDeviceId !== "" ? envDeviceId : await store.get("device-id").catch(() => null);
  const storedToken = await store.get("device-token").catch(() => null);
  return {
    deviceId,
    deviceToken: storedToken,
    source: storedToken === null ? "none" : "keychain",
    store: store.describe(),
  };
}

export async function persistCredentials(store: SecretStore, credentials: { deviceId: string; deviceToken: string }): Promise<void> {
  await store.set("device-id", credentials.deviceId);
  await store.set("device-token", credentials.deviceToken);
}

export async function forgetCredentials(store: SecretStore): Promise<{ deviceId: boolean; deviceToken: boolean }> {
  return { deviceToken: await store.delete("device-token"), deviceId: await store.delete("device-id") };
}

/** A token rendered safe for a sentence: presence, never a prefix that identifies it. */
export function describeSecret(value: string | null): string {
  return value === null || value === "" ? "missing" : `set (${value.length} chars)`;
}

function firstLine(value: string): string {
  return value.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}
