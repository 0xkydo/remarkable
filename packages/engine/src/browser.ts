import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EngineError } from "./errors.js";

/**
 * Chromium, owned by the app.
 *
 * The packaged app cannot assume the user has Playwright, Node or a browser
 * cache, so the engine keeps one browser directory of its own and downloads
 * `chromium-headless-shell` into it the first time someone converts HTML.
 * PDF-only use never touches this file.
 *
 * Playwright resolves browsers from `PLAYWRIGHT_BROWSERS_PATH`; the engine sets
 * that to {@link BrowserManager.directory} and launches whatever lives there,
 * never the user's own Playwright cache.
 */

export type BrowserPhase = "ready" | "missing" | "installing" | "failed";

export interface BrowserProgress {
  bytes: number;
  /** rough published download size; the unpacked browser is larger */
  approximateBytes: number;
  fraction: number | null;
}

export type BrowserSource = "app" | "system" | "none";

export interface BrowserStatus {
  phase: BrowserPhase;
  installed: boolean;
  /** `app` = downloaded into the app's own directory, `system` = a Playwright cache that was already there */
  source: BrowserSource;
  channel: string;
  directory: string;
  executablePath: string | null;
  bytesOnDisk: number;
  progress: BrowserProgress | null;
  attempts: number;
  error: { code: string; message: string; retryable: boolean } | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export type BrowserInstaller = (context: { directory: string; onOutput: (line: string) => void }) => Promise<void>;

export interface BrowserManagerOptions {
  directory: string;
  /**
   * Also look in the user's Playwright cache when the app directory is empty.
   * True in development and tests (a `pnpm exec playwright install` should just
   * work); the packaged app leaves it on as a convenience — an app-owned
   * download always wins.
   */
  systemFallback?: boolean;
  systemDirectory?: string;
  /** where the lock and the last failure live; defaults next to the directory */
  stateDirectory?: string;
  installer?: BrowserInstaller;
  now?: () => number;
  pollMs?: number;
  log?: (line: string) => void;
  approximateBytes?: number;
}

interface PersistedState {
  phase?: "failed";
  attempts?: number;
  error?: { code: string; message: string; retryable: boolean };
  finishedAt?: number;
}

const SHELL_PREFIX = "chromium_headless_shell-";
const SHELL_BINARIES = ["chrome-headless-shell", "headless_shell"];
const LOCK_FILE = "browser-install.lock";
const STATE_FILE = "browser-state.json";
const DEFAULT_APPROXIMATE_BYTES = 130 * 1024 * 1024;
const LOCK_STALE_MS = 15 * 60_000;

const isAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Depth-limited search: `<dir>/chromium_headless_shell-<rev>/<platform>/chrome-headless-shell`. */
function findExecutable(directory: string): string | null {
  if (!existsSync(directory)) return null;
  let revisions: string[];
  try {
    revisions = readdirSync(directory)
      .filter((name) => name.startsWith(SHELL_PREFIX) || name.startsWith("chromium-"))
      .sort()
      .reverse();
  } catch {
    return null;
  }
  for (const revision of revisions) {
    const revisionDir = join(directory, revision);
    let platforms: string[];
    try {
      platforms = readdirSync(revisionDir);
    } catch {
      continue;
    }
    for (const platform of platforms) {
      const platformDir = join(revisionDir, platform);
      if (!existsSync(platformDir)) continue;
      for (const binary of SHELL_BINARIES) {
        const candidate = join(platformDir, binary);
        if (existsSync(candidate)) return candidate;
        // full Chromium builds nest the binary one level deeper inside an .app
        const nested = join(platformDir, "Chromium.app", "Contents", "MacOS", "Chromium");
        if (existsSync(nested)) return nested;
      }
    }
  }
  return null;
}

function directoryBytes(directory: string, budget = 4000): number {
  let total = 0;
  let visited = 0;
  const walk = (current: string): void => {
    if (visited > budget) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > budget) return;
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        try {
          total += statSync(path).size;
        } catch {
          // a file that vanished mid-walk simply does not count
        }
      }
    }
  };
  walk(directory);
  return total;
}

/** Runs `playwright install chromium-headless-shell` with the app's browser path. */
const defaultInstaller: BrowserInstaller = async ({ directory, onOutput }) => {
  const cli = resolvePlaywrightCli();
  if (cli === null) {
    throw new EngineError("BROWSER_INSTALL_UNAVAILABLE", "the bundled Playwright installer is missing; reinstall the app", {
      details: { cli: null },
    });
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "install", "chromium-headless-shell"], {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: directory, PLAYWRIGHT_SKIP_BROWSER_GC: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) if (line.trim() !== "") onOutput(line.trim());
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4000);
      for (const line of chunk.split("\n")) if (line.trim() !== "") onOutput(line.trim());
    });
    child.on("error", (error) => reject(new EngineError("BROWSER_INSTALL_FAILED", `could not run the browser installer: ${error.message}`, { retryable: true, cause: error })));
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const hint = /ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|offline/i.test(stderr)
        ? " — the download could not reach the network; try again when you are online"
        : "";
      reject(new EngineError("BROWSER_INSTALL_FAILED", `the browser installer exited with code ${code}${hint}`, { retryable: true, details: { exitCode: code } }));
    });
  });
};

/** Playwright's default cache, used only when the app directory is empty. */
function defaultSystemDirectory(): string {
  const configured = process.env["PLAYWRIGHT_BROWSERS_PATH"];
  if (configured !== undefined && configured !== "0" && configured !== "") return configured;
  const home = process.env["HOME"] ?? "";
  if (process.platform === "darwin") return join(home, "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") return join(process.env["LOCALAPPDATA"] ?? home, "ms-playwright");
  return join(process.env["XDG_CACHE_HOME"] ?? join(home, ".cache"), "ms-playwright");
}

function resolvePlaywrightCli(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("playwright");
    const candidate = join(dirname(entry), "cli.js");
    if (existsSync(candidate)) return candidate;
    const sibling = join(dirname(dirname(entry)), "playwright", "cli.js");
    return existsSync(sibling) ? sibling : null;
  } catch {
    return null;
  }
}

export class BrowserManager {
  readonly directory: string;
  readonly #systemDirectory: string | null;
  readonly #stateDirectory: string;
  readonly #installer: BrowserInstaller;
  readonly #now: () => number;
  readonly #pollMs: number;
  readonly #log: (line: string) => void;
  readonly #approximateBytes: number;
  #installing: Promise<BrowserStatus> | null = null;
  #startedAt: number | null = null;
  #finishedAt: number | null = null;
  #lastError: BrowserStatus["error"] = null;
  #attempts = 0;
  #lastProgress: number | null = null;
  #childOutput: string[] = [];

  constructor(options: BrowserManagerOptions) {
    this.directory = options.directory;
    this.#systemDirectory = options.systemFallback === false ? null : (options.systemDirectory ?? defaultSystemDirectory());
    this.#stateDirectory = options.stateDirectory ?? dirname(options.directory);
    this.#installer = options.installer ?? defaultInstaller;
    this.#now = options.now ?? (() => Date.now());
    this.#pollMs = options.pollMs ?? 400;
    this.#log = options.log ?? (() => undefined);
    this.#approximateBytes = options.approximateBytes ?? DEFAULT_APPROXIMATE_BYTES;
    const persisted = this.#readState();
    this.#attempts = persisted?.attempts ?? 0;
    this.#lastError = persisted?.error ?? null;
    this.#finishedAt = persisted?.finishedAt ?? null;
  }

  /** Must happen before Playwright is imported or a browser is launched. */
  /**
   * Playwright reads this before every launch, so pointing it at the app
   * directory (even while empty) is what makes a missing browser a clear error
   * instead of a silent fallback to some other install.
   */
  applyEnvironment(env: NodeJS.ProcessEnv = process.env): void {
    env["PLAYWRIGHT_BROWSERS_PATH"] = this.#resolve()?.directory ?? this.directory;
  }

  executablePath(): string | null {
    return this.#resolve()?.executablePath ?? null;
  }

  source(): BrowserSource {
    return this.#resolve()?.source ?? "none";
  }

  #resolve(): { executablePath: string; directory: string; source: BrowserSource } | null {
    const own = findExecutable(this.directory);
    if (own !== null) return { executablePath: own, directory: this.directory, source: "app" };
    if (this.#systemDirectory !== null) {
      const system = findExecutable(this.#systemDirectory);
      if (system !== null) return { executablePath: system, directory: this.#systemDirectory, source: "system" };
    }
    return null;
  }

  status(): BrowserStatus {
    const resolved = this.#resolve();
    const executablePath = resolved?.executablePath ?? null;
    const installed = executablePath !== null;
    const foreign = installed ? null : this.#readLock();
    const installing = this.#installing !== null || foreign !== null;
    const bytesOnDisk = directoryBytes(this.directory);
    const phase: BrowserPhase = installed ? "ready" : installing ? "installing" : this.#lastError !== null ? "failed" : "missing";
    return {
      phase,
      installed,
      source: resolved?.source ?? "none",
      channel: "chromium-headless-shell",
      directory: this.directory,
      executablePath,
      bytesOnDisk,
      progress: installing
        ? {
            bytes: bytesOnDisk,
            approximateBytes: this.#approximateBytes,
            fraction: this.#approximateBytes > 0 ? Math.min(0.99, bytesOnDisk / this.#approximateBytes) : null,
          }
        : null,
      attempts: this.#attempts,
      error: installed ? null : this.#lastError,
      startedAt: this.#startedAt,
      finishedAt: this.#finishedAt,
    };
  }

  /**
   * Starts (or joins) the one install for this directory. Safe to call from two
   * UI requests, two engine threads or two processes: the extra callers watch
   * the same lock and the same directory.
   */
  install(): Promise<BrowserStatus> {
    this.#installing ??= this.#runInstall().finally(() => {
      this.#installing = null;
    });
    return this.#installing;
  }

  /** Starts the install and returns immediately with the current status. */
  startInstall(): BrowserStatus {
    void this.install().catch(() => undefined);
    return this.status();
  }

  /** Waits for an install that another process started, without starting a second one. */
  async waitForInstalled(timeoutMs = LOCK_STALE_MS): Promise<BrowserStatus> {
    const deadline = this.#now() + timeoutMs;
    while (this.#now() < deadline) {
      if (this.executablePath() !== null) return this.status();
      if (this.#readLock() === null && this.#installing === null) return this.status();
      await new Promise<void>((resolve) => setTimeout(resolve, this.#pollMs));
    }
    return this.status();
  }

  async #runInstall(): Promise<BrowserStatus> {
    const existing = this.executablePath();
    if (existing !== null) {
      this.#lastError = null;
      return this.status();
    }
    mkdirSync(this.directory, { recursive: true });
    this.#attempts += 1;
    this.#startedAt = this.#now();
    this.#finishedAt = null;
    this.#lastError = null;
    this.#childOutput = [];
    this.#writeLock();
    const observedSize = (): void => {
      try {
        this.#lastProgress = directoryBytes(this.directory);
      } catch {
        // progress is cosmetic
      }
    };
    const timer = setInterval(observedSize, this.#pollMs);
    try {
      await this.#installer({
        directory: this.directory,
        onOutput: (line) => {
          this.#childOutput = [...this.#childOutput.slice(-20), line];
          this.#log(`[browser] ${line}`);
        },
      });
      const executablePath = this.executablePath();
      if (executablePath === null) {
        throw new EngineError("BROWSER_INSTALL_FAILED", "the installer finished but no browser was found", { retryable: true });
      }
      this.#finishedAt = this.#now();
      this.#writeState();
      return this.status();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "BROWSER_INSTALL_FAILED";
      this.#lastError = { code, message, retryable: true };
      this.#finishedAt = this.#now();
      this.#writeState();
      throw error instanceof EngineError ? error : new EngineError("BROWSER_INSTALL_FAILED", message, { retryable: true, cause: error });
    } finally {
      clearInterval(timer);
      this.#removeLock();
      this.#lastProgress = null;
    }
  }

  /** Called from the engine's shutdown: stops polling but leaves the lock to expire. */
  close(): void {
    this.#installing = null;
  }

  #lockPath(): string {
    return join(this.#stateDirectory, LOCK_FILE);
  }

  #writeLock(): void {
    try {
      mkdirSync(this.#stateDirectory, { recursive: true });
      writeFileSync(this.#lockPath(), JSON.stringify({ pid: process.pid, startedAt: this.#startedAt }), "utf8");
    } catch {
      // a missing lock only costs a duplicate download
    }
  }

  #removeLock(): void {
    try {
      rmSync(this.#lockPath(), { force: true });
    } catch {
      // already gone
    }
  }

  #readLock(): { pid: number; startedAt: number } | null {
    try {
      const parsed = JSON.parse(readFileSync(this.#lockPath(), "utf8")) as { pid?: number; startedAt?: number };
      const pid = parsed.pid ?? 0;
      const startedAt = parsed.startedAt ?? 0;
      const fresh = this.#now() - startedAt < LOCK_STALE_MS;
      if (!fresh || !isAlive(pid)) {
        this.#removeLock();
        return null;
      }
      return { pid, startedAt };
    } catch {
      return null;
    }
  }

  #readState(): PersistedState | null {
    try {
      return JSON.parse(readFileSync(join(this.#stateDirectory, STATE_FILE), "utf8")) as PersistedState;
    } catch {
      return null;
    }
  }

  #writeState(): void {
    try {
      mkdirSync(this.#stateDirectory, { recursive: true });
      const state: PersistedState = { attempts: this.#attempts, finishedAt: this.#finishedAt ?? this.#now() };
      if (this.#lastError !== null) {
        state.phase = "failed";
        state.error = this.#lastError;
      }
      writeFileSync(join(this.#stateDirectory, STATE_FILE), JSON.stringify(state), "utf8");
    } catch {
      // state is a convenience, not a source of truth
    }
  }
}

/** True when a conversion failed only because no browser is downloaded yet. */
export function isMissingBrowserError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/Executable doesn't exist|browserType\.launch|Executable doesn't exist at/i.test(message)) return true;
  const code = (error as { details?: { code?: unknown } }).details?.code;
  return code === "BROWSER_MISSING";
}
