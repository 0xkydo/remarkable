import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { PagePreset } from "./converter/types.js";

/**
 * Hostnames, token lifetimes, poll intervals and concurrency are configuration,
 * not protocol guarantees. Every one of these is overridable by flag or env so a
 * regional host or a shorter TTL never needs a code change.
 */
export interface HostConfig {
  auth: string;
  sync: string;
  discovery: string;
  notifications: string;
}

export const DEFAULT_HOSTS: HostConfig = {
  auth: "https://webapp-prod.cloud.remarkable.engineering",
  sync: "https://internal.cloud.remarkable.com",
  discovery: "https://internal.cloud.remarkable.com",
  notifications: "https://internal.cloud.remarkable.com",
};

export interface Tunables {
  /** bounded parallelism for cold metadata reads (rmapi defaults to 20; 4 is the conservative start) */
  coldConcurrency: number;
  /** conservative root polling interval used even when notifications are healthy */
  pollIntervalMs: number;
  /** generation-CAS attempts before an operation is parked as an error */
  commitAttempts: number;
  requestTimeoutMs: number;
  /** observed TTL is reported as ~24h by published clients; treat as a hint */
  userTokenTtlSeconds: number;
  tokenRefreshMarginSeconds: number;
  uploadRetry: { attempts: number; baseDelayMs: number; maxDelayMs: number };
  /** what this client writes; production currently rejects new schema-3 roots */
  writeSchemaVersion: 4;
  /** parallel HTML→PDF conversions; Chromium printing is CPU bound */
  conversionConcurrency: number;
  /** hard budget for one conversion, browser launch included */
  conversionTimeoutMs: number;
  /** device-native page box used when a caller does not pick one */
  conversionDefaultPage: PagePreset;
}

export const DEFAULT_TUNABLES: Tunables = {
  coldConcurrency: 4,
  pollIntervalMs: 45_000,
  commitAttempts: 5,
  requestTimeoutMs: 20_000,
  userTokenTtlSeconds: 86_400,
  tokenRefreshMarginSeconds: 300,
  uploadRetry: { attempts: 4, baseDelayMs: 250, maxDelayMs: 4_000 },
  writeSchemaVersion: 4,
  conversionConcurrency: 2,
  conversionTimeoutMs: 45_000,
  conversionDefaultPage: "rm-2",
};

export interface FixtureConfig {
  /** directory holding the deterministic fake cloud */
  dir: string;
  /** the simulated tablet syncs when polled; tests turn this off for determinism */
  deviceAutoSync: boolean;
  deviceName: string;
  deviceId: string;
  /** milliseconds an auto-syncing fixture device waits before mirroring a new root */
  deviceSyncDelayMs: number;
}

export interface HttpConfig {
  hosts: HostConfig;
  accountId: string;
  deviceId: string;
  /** device token from one-time-code pairing; read from the keychain by the shell */
  deviceToken?: string;
  deviceDescription: string;
}

export interface EngineConfig {
  home: string;
  /** app-owned Playwright browser cache; Chromium is downloaded here on first HTML use */
  browserDir: string;
  /** use an existing Playwright cache when the app has none (dev convenience; see BrowserManager) */
  browserSystemFallback: boolean;
  mode: "fixture" | "http";
  accountId: string;
  fixture?: FixtureConfig;
  http?: HttpConfig;
  tunables: Tunables;
}

export interface ConfigOverrides {
  home?: string;
  mode?: "fixture" | "http";
  accountId?: string;
  fixtureDir?: string;
  fixtureDeviceAutoSync?: boolean;
  fixtureDeviceSyncDelayMs?: number;
  deviceToken?: string;
  deviceId?: string;
  browserDir?: string;
  browserSystemFallback?: boolean;
  syncHost?: string;
  authHost?: string;
  discoveryHost?: string;
  notificationsHost?: string;
  coldConcurrency?: number;
  pollIntervalMs?: number;
  commitAttempts?: number;
  env?: NodeJS.ProcessEnv;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

function numberFrom(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function resolveConfig(overrides: ConfigOverrides = {}): EngineConfig {
  const env = overrides.env ?? process.env;
  const home = expandHome(overrides.home ?? env["REMARKABLE_HOME"] ?? join(homedir(), ".remarkable"));
  const mode = overrides.mode ?? (env["REMARKABLE_MODE"] === "http" ? "http" : "fixture");
  const accountId = overrides.accountId ?? env["REMARKABLE_ACCOUNT"] ?? (mode === "fixture" ? "demo" : "default");

  const tunables: Tunables = {
    ...DEFAULT_TUNABLES,
    coldConcurrency: overrides.coldConcurrency ?? numberFrom(env["REMARKABLE_COLD_CONCURRENCY"], DEFAULT_TUNABLES.coldConcurrency),
    pollIntervalMs: overrides.pollIntervalMs ?? numberFrom(env["REMARKABLE_POLL_INTERVAL_MS"], DEFAULT_TUNABLES.pollIntervalMs),
    commitAttempts: overrides.commitAttempts ?? numberFrom(env["REMARKABLE_COMMIT_ATTEMPTS"], DEFAULT_TUNABLES.commitAttempts),
    userTokenTtlSeconds: numberFrom(env["REMARKABLE_TOKEN_TTL_SECONDS"], DEFAULT_TUNABLES.userTokenTtlSeconds),
    conversionConcurrency: numberFrom(env["REMARKABLE_CONVERSION_CONCURRENCY"], DEFAULT_TUNABLES.conversionConcurrency),
    conversionTimeoutMs: numberFrom(env["REMARKABLE_CONVERSION_TIMEOUT_MS"], DEFAULT_TUNABLES.conversionTimeoutMs),
    conversionDefaultPage: isPagePreset(env["REMARKABLE_CONVERSION_PAGE"]) ? (env["REMARKABLE_CONVERSION_PAGE"] as PagePreset) : DEFAULT_TUNABLES.conversionDefaultPage,
  };

  const fixtureDir = expandHome(overrides.fixtureDir ?? env["REMARKABLE_FIXTURE_CLOUD"] ?? join(home, "demo-cloud"));
  const http: HttpConfig = {
    hosts: {
      auth: overrides.authHost ?? env["REMARKABLE_AUTH_HOST"] ?? DEFAULT_HOSTS.auth,
      sync: overrides.syncHost ?? env["REMARKABLE_SYNC_HOST"] ?? DEFAULT_HOSTS.sync,
      discovery: overrides.discoveryHost ?? env["REMARKABLE_DISCOVERY_HOST"] ?? DEFAULT_HOSTS.discovery,
      notifications: overrides.notificationsHost ?? env["REMARKABLE_NOTIFICATIONS_HOST"] ?? DEFAULT_HOSTS.notifications,
    },
    accountId,
    deviceId: overrides.deviceId ?? env["REMARKABLE_DEVICE_ID"] ?? "",
    deviceToken: overrides.deviceToken ?? env["REMARKABLE_DEVICE_TOKEN"],
    deviceDescription: env["REMARKABLE_DEVICE_DESC"] ?? "desktop-macos",
  };

  return {
    home,
    browserDir: overrides.browserDir ?? env["REMARKABLE_BROWSER_DIR"] ?? join(home, "browsers"),
    browserSystemFallback: overrides.browserSystemFallback ?? env["REMARKABLE_BROWSER_SYSTEM_FALLBACK"] !== "0",
    mode,
    accountId,
    tunables,
    ...(mode === "fixture"
      ? {
          fixture: {
            dir: fixtureDir,
            deviceAutoSync: overrides.fixtureDeviceAutoSync ?? env["REMARKABLE_FIXTURE_DEVICE_AUTOSYNC"] !== "0",
            deviceName: env["REMARKABLE_FIXTURE_DEVICE_NAME"] ?? "reMarkable Paper Pro",
            deviceId: env["REMARKABLE_FIXTURE_DEVICE_ID"] ?? "fixture-device-paper-pro-1",
            deviceSyncDelayMs: overrides.fixtureDeviceSyncDelayMs ?? numberFrom(env["REMARKABLE_FIXTURE_DEVICE_DELAY_MS"], 0),
          },
        }
      : { http }),
  };
}

const PAGE_PRESETS: readonly string[] = ["rm-2", "a4", "letter", "rm-paper-pro"];

export function isPagePreset(value: unknown): value is PagePreset {
  return typeof value === "string" && PAGE_PRESETS.includes(value);
}

export function describeTunables(tunables: Tunables): string {
  return [
    `cold concurrency ${tunables.coldConcurrency}`,
    `poll ${tunables.pollIntervalMs}ms`,
    `commit attempts ${tunables.commitAttempts}`,
    `token ttl hint ${tunables.userTokenTtlSeconds}s`,
    `conversions ${tunables.conversionConcurrency} at a time (${tunables.conversionDefaultPage})`,
  ].join(", ");
}
