import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolveConfig, type ConfigOverrides, type EngineConfig } from "./config.js";
import { BlobStore } from "./blobs.js";
import { Store, type OpRow } from "./store.js";
import { Catalog, type LibrarySnapshot, type ReconcileOutcome } from "./catalog.js";
import { SendService, type SendInput } from "./send.js";
import { FixtureCloud } from "./transport/fixture.js";
import { HttpTransport, MissingAuthTransport } from "./transport/http.js";
import { DeviceUserTokenProvider } from "./transport/auth.js";
import type { CloudTransport, TransportStats } from "./transport/types.js";
import type { PreviewView } from "./send.js";
import { BrowserManager, type BrowserStatus } from "./browser.js";
import { TrivialHtmlConverter } from "./converter/trivial-html.js";
import { PlaywrightHtmlConverter } from "./converter/playwright.js";
import { seedDemoLibrary } from "./seed.js";
import type { ConversionProvenance, ConverterOptions, HtmlConverter } from "./converter/types.js";
import { EngineError, asEngineError } from "./errors.js";
import { LEVEL_ORDER, evidenceFromOp, levelFromOpState, reachedLevel, type SyncEvidence, type SyncLevel } from "./state.js";

export interface EngineStatus {
  app: { name: string; version: string; startedAt: number; uptimeMs: number };
  mode: "fixture" | "http";
  accountId: string;
  home: string;
  catalog: {
    rootHash: string | null;
    generation: number;
    syncedAt: number | null;
    stale: boolean;
    lastError: string | null;
    items: number;
    visible: number;
    hidden: number;
    requestCount: number;
  };
  device: { observable: boolean; id: string | null; name: string | null; lastEventAt: number | null; lastEvent: string | null };
  ops: { total: number; pending: number; errors: number; cloudVisible: number; deviceVerified: number };
  conversion: ConversionStats;
  browser: BrowserStatus;
  transport: TransportStats;
  tunables: EngineConfig["tunables"];
}

export interface ConversionStats {
  converter: string;
  queued: number;
  running: number;
  completed: number;
  failed: number;
}

export interface OpView {
  opId: string;
  docId: string;
  title: string;
  /** folder id the document was written into */
  folder: string;
  /** the same folder's name, so an agent need not join with /api/library */
  folderName: string | null;
  state: OpRow["state"];
  level: SyncLevel;
  evidence: SyncEvidence;
  attempts: number;
  retryable: boolean;
  createdAt: number;
  updatedAt: number;
  verifiedAt: number | null;
  deviceVerifiedAt: number | null;
  cloudGeneration: number | null;
  error: { code: string | null; message: string | null } | null;
  conversion: ConversionProvenance | null;
}

export interface EngineOptions extends ConfigOverrides {
  transport?: CloudTransport;
  converter?: HtmlConverter;
  browser?: BrowserManager;
  now?: () => number;
}

const VERSION = "0.1.0";

export class Engine {
  readonly config: EngineConfig;
  readonly browser: BrowserManager;
  readonly store: Store;
  readonly blobs: BlobStore;
  readonly transport: CloudTransport;
  readonly catalog: Catalog;
  readonly sendService: SendService;
  readonly converter: HtmlConverter;
  readonly startedAt: number;
  readonly #now: () => number;
  readonly #inflightOps = new Map<string, Promise<OpRow>>();
  #deviceInfo: { id: string | null; name: string | null } = { id: null, name: null };

  constructor(options: EngineOptions = {}) {
    this.config = resolveConfig(options);
    this.#now = options.now ?? (() => Date.now());
    this.startedAt = this.#now();
    this.store = new Store(join(this.config.home, "state", "remarkable.db"));
    this.browser = options.browser ?? new BrowserManager({ directory: this.config.browserDir, systemFallback: this.config.browserSystemFallback });
    this.browser.applyEnvironment();
    this.blobs = new BlobStore(join(this.config.home, "blobs"), this.store);
    this.transport = options.transport ?? this.#createTransport();
    this.catalog = new Catalog({
      store: this.store,
      blobs: this.blobs,
      transport: this.transport,
      accountId: this.config.accountId,
      coldConcurrency: this.config.tunables.coldConcurrency,
      now: this.#now,
      retryDelays: async (attempt) => {
        await new Promise<void>((resolve) => setTimeout(resolve, this.config.tunables.uploadRetry.baseDelayMs * attempt));
      },
    });
    this.converter = options.converter ?? this.#createConverter();
    this.sendService = new SendService({
      store: this.store,
      blobs: this.blobs,
      transport: this.transport,
      accountId: this.config.accountId,
      commitAttempts: this.config.tunables.commitAttempts,
      now: this.#now,
      converter: this.converter,
    });
  }

  #createTransport(): CloudTransport {
    if (this.config.mode === "http") {
      const http = this.config.http;
      // an unpaired app still opens: status, library and auth all explain what is
      // missing, and the first network call raises AUTH_REQUIRED
      if (http === undefined || http.deviceToken === undefined || http.deviceToken === "") return new MissingAuthTransport();
      const tokens = new DeviceUserTokenProvider({
        authHost: http.hosts.auth,
        deviceToken: http.deviceToken,
        ttlHintSeconds: this.config.tunables.userTokenTtlSeconds,
        refreshMarginSeconds: this.config.tunables.tokenRefreshMarginSeconds,
      });
      return new HttpTransport({ syncHost: http.hosts.sync, tokens, timeoutMs: this.config.tunables.requestTimeoutMs });
    }
    if (this.config.fixture === undefined) throw new EngineError("INVALID_INPUT", "fixture mode needs a fixture directory");
    const fixtureDir = this.config.fixture.dir;
    if (!existsSync(join(fixtureDir, "cloud.json"))) {
      mkdirSync(join(fixtureDir), { recursive: true });
      seedDemoLibrary({ dir: fixtureDir, accountId: this.config.accountId });
    }
    return new FixtureCloud(fixtureDir, {
      deviceAutoSync: this.config.fixture.deviceAutoSync,
      deviceId: this.config.fixture.deviceId,
      deviceName: this.config.fixture.deviceName,
      deviceSyncDelayMs: this.config.fixture.deviceSyncDelayMs,
    });
  }

  /**
   * Production default is the real converter; `REMARKABLE_CONVERTER=trivial`
   * keeps browser-free deterministic runs available (tests, smoke scripts that
   * only move PDFs).
   */
  #createConverter(): HtmlConverter {
    if (process.env["REMARKABLE_CONVERTER"] === "trivial") return new TrivialHtmlConverter();
    return new PlaywrightHtmlConverter({
      concurrency: this.config.tunables.conversionConcurrency,
      defaultPage: this.config.tunables.conversionDefaultPage,
      timeoutMs: this.config.tunables.conversionTimeoutMs,
      prepareBrowser: () => this.browser.applyEnvironment(),
    });
  }

  browserStatus(): BrowserStatus {
    return this.browser.status();
  }

  /** Starts the one-time Chromium download and returns at once; poll browserStatus() for progress. */
  startBrowserInstall(): BrowserStatus {
    return this.browser.startInstall();
  }

  installBrowser(): Promise<BrowserStatus> {
    return this.browser.install();
  }

  conversationStats(): ConversionStats {
    const stats = this.converter.stats?.() ?? { queued: 0, running: 0, completed: 0, failed: 0 };
    return { converter: this.converter.name, ...stats };
  }

  async initialise(): Promise<void> {
    const device = this.transport.device;
    if (device !== undefined) {
      this.#deviceInfo = await device.describe();
    }
  }

  status(): EngineStatus {
    const library = this.catalog.listLibrary({ includeHidden: true });
    const ops = this.store.listOps(this.config.accountId, 200);
    const state = this.store.getRootState(this.config.accountId);
    const now = this.#now();
    const deviceEvents = this.store.listDeviceEvents(this.config.accountId, 1);
    return {
      app: { name: "remarkable", version: VERSION, startedAt: this.startedAt, uptimeMs: now - this.startedAt },
      mode: this.config.mode,
      accountId: this.config.accountId,
      home: this.config.home,
      catalog: {
        rootHash: state.current_hash,
        generation: state.current_generation,
        syncedAt: state.synced_at,
        stale: state.last_error !== null,
        lastError: state.last_error,
        items: library.counts.items,
        visible: library.counts.visible,
        hidden: library.counts.hidden,
        requestCount: state.last_request_count,
      },
      device: {
        observable: this.transport.device !== undefined,
        id: this.#deviceInfo.id,
        name: this.#deviceInfo.name,
        lastEventAt: deviceEvents[0]?.at ?? null,
        lastEvent: deviceEvents[0]?.event ?? null,
      },
      ops: {
        total: ops.length,
        pending: ops.filter((op) => op.state !== "error" && op.state !== "device-verified").length,
        errors: ops.filter((op) => op.state === "error").length,
        cloudVisible: ops.filter((op) => reachedLevel(levelFromOpState(op.state), "cloud-visible")).length,
        deviceVerified: ops.filter((op) => op.state === "device-verified").length,
      },
      conversion: this.conversationStats(),
      browser: this.browser.status(),
      transport: { ...this.transport.stats },
      tunables: this.config.tunables,
    };
  }

  library(options: { includeHidden?: boolean } = {}): LibrarySnapshot {
    return this.catalog.listLibrary(options);
  }

  async refresh(options: { force?: boolean } = {}): Promise<ReconcileOutcome> {
    return this.catalog.reconcile({ force: options.force ?? false });
  }

  async send(input: SendInput): Promise<{ op: OpRow; reused: boolean; converted: boolean }> {
    return this.sendService.enqueue(input);
  }

  /** Convert HTML without sending it, for inspection in the app or the CLI. */
  async preview(input: SendInput & { title?: string }): Promise<PreviewView> {
    return this.sendService.convertForPreview(input);
  }

  previewPdf(previewId: string): { path: string; bytes: number } {
    const preview = this.store.getPreview(previewId, this.config.accountId);
    if (preview === undefined) throw new EngineError("NOT_FOUND", `conversion preview ${previewId} is not available`);
    return { path: this.blobs.path(preview.pdf_hash), bytes: this.blobs.size(preview.pdf_hash) ?? 0 };
  }

  previews(): ReturnType<Store["listPreviews"]> {
    return this.store.listPreviews(this.config.accountId, 20);
  }

  opView(op: OpRow): OpView {
    return {
      opId: op.op_id,
      docId: op.doc_uuid,
      title: op.title,
      folder: op.parent,
      folderName: this.#folderName(op.parent),
      state: op.state,
      level: levelFromOpState(op.state),
      evidence: evidenceFromOp(op),
      attempts: op.attempts,
      retryable: op.retryable === 1,
      createdAt: op.created_at,
      updatedAt: op.updated_at,
      verifiedAt: op.verified_at,
      deviceVerifiedAt: op.device_verified_at,
      cloudGeneration: op.cloud_generation,
      error: op.state === "error" ? { code: op.last_error_code, message: op.last_error } : null,
      conversion: parseConversion(op.conversion_json),
    };
  }

  #folderName(folderId: string): string | null {
    if (folderId === "") return null;
    const folder = this.catalog.listLibrary({ includeHidden: true }).folders.find((candidate) => candidate.id === folderId);
    return folder === undefined ? null : folder.name;
  }

  ops(): OpView[] {
    return this.store.listOps(this.config.accountId, 200).map((op) => this.opView(op));
  }

  op(opId: string): OpView {
    return this.opView(this.sendService.get(opId));
  }

  async advance(opId: string): Promise<OpRow> {
    const inflight = this.#inflightOps.get(opId);
    if (inflight !== undefined) return inflight;
    const promise = this.sendService.advance(opId).finally(() => this.#inflightOps.delete(opId));
    this.#inflightOps.set(opId, promise);
    return promise;
  }

  async drive(opId: string, options: { until: "local" | "cloud" | "device"; timeoutMs?: number; pollMs?: number }): Promise<{ op: OpRow; reached: boolean; timedOut: boolean }> {
    const target: SyncLevel = options.until === "device" ? "tablet-sync-observed" : options.until === "cloud" ? "cloud-visible" : "local";
    const deadline = this.#now() + (options.timeoutMs ?? 30_000);
    const pollMs = options.pollMs ?? 100;
    for (;;) {
      let op = await this.advance(opId);
      if (options.until === "device") {
        if (op.state === "cloud-visible") this.sendService.waitForDevice(opId);
        await this.pollDeviceEvidence();
      }
      op = this.sendService.get(opId);
      if (reachedLevel(levelFromOpState(op.state), target)) return { op, reached: true, timedOut: false };
      if (op.state === "error" && op.retryable === 0) return { op, reached: false, timedOut: false };
      if (this.#now() >= deadline) return { op, reached: false, timedOut: true };
      await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async pollDeviceEvidence(): Promise<{ newEvents: number; updated: number }> {
    const device = this.transport.device;
    if (device === undefined) return { newEvents: 0, updated: 0 };
    const since = this.store.lastDeviceSeq(this.config.accountId);
    const signals = await device.pollEvents(since);
    let updated = 0;
    for (const signal of signals) {
      const inserted = this.store.addDeviceEvent({
        seq: signal.seq,
        accountId: this.config.accountId,
        at: signal.at,
        event: signal.event,
        sourceDeviceId: signal.sourceDeviceId,
        sourceDeviceDesc: signal.sourceDeviceDesc,
        docUuid: signal.docUuid,
        generation: signal.generation,
        raw: JSON.stringify(signal.raw),
      });
      if (!inserted) continue;
      for (const op of this.store.listActiveOps(this.config.accountId)) {
        if (op.state !== "cloud-visible" && op.state !== "waiting-for-device" && op.state !== "tablet-sync-observed") continue;
        const mentionsDocument = signal.docUuid !== null && signal.docUuid === op.doc_uuid;
        const generationAtLeastCommit = signal.generation !== null && op.cloud_generation !== null && signal.generation >= op.cloud_generation;
        if (!mentionsDocument && !generationAtLeastCommit) continue;
        if (op.state !== "tablet-sync-observed") {
          this.store.updateOp(op.op_id, { state: "tablet-sync-observed", device_state: signal.sourceDeviceDesc ?? signal.sourceDeviceId, updated_at: this.#now() });
          this.store.logEvent(this.config.accountId, "op.tablet-sync-observed", { opId: op.op_id, docUuid: op.doc_uuid, data: { generation: signal.generation, device: signal.sourceDeviceDesc } });
          updated += 1;
        }
        const holds = await device.hasPdf(op.doc_uuid, op.pdf_hash);
        if (holds) {
          this.store.updateOp(op.op_id, { state: "device-verified", device_verified_at: this.#now(), updated_at: this.#now() });
          this.store.logEvent(this.config.accountId, "op.device-verified", { opId: op.op_id, docUuid: op.doc_uuid, data: { device: signal.sourceDeviceDesc } });
          updated += 1;
        }
      }
    }
    return { newEvents: signals.length, updated };
  }

  async simulateDeviceSync(): Promise<void> {
    if (this.transport.device?.simulateSync === undefined) {
      throw new EngineError("INVALID_INPUT", "device simulation is only available with the fixture transport");
    }
    await this.transport.device.simulateSync();
  }

  async openOnDevice(docUuid: string): Promise<void> {
    if (this.transport.device?.openOnDevice === undefined) {
      throw new EngineError("INVALID_INPUT", "device simulation is only available with the fixture transport");
    }
    await this.transport.device.openOnDevice(docUuid);
  }

  async openDocument(reference: string): Promise<{ item: Awaited<ReturnType<Catalog["openDocument"]>>["item"]; path: string; cached: boolean; bytes: number; hash: string }> {
    try {
      return await this.catalog.openDocument(reference);
    } catch (error) {
      throw asEngineError(error, "TRANSPORT_ERROR");
    }
  }

  async verifyOperation(opId: string): Promise<{ op: OpView; deviceHoldsPdf: boolean | null }> {
    const op = this.sendService.get(opId);
    let deviceHoldsPdf: boolean | null = null;
    if (this.transport.device !== undefined) {
      deviceHoldsPdf = await this.transport.device.hasPdf(op.doc_uuid, op.pdf_hash);
      if (deviceHoldsPdf && op.state !== "device-verified") {
        this.store.updateOp(op.op_id, { state: "device-verified", device_verified_at: this.#now(), updated_at: this.#now() });
        this.store.logEvent(this.config.accountId, "op.device-verified", { opId: op.op_id, docUuid: op.doc_uuid, data: { via: "verify" } });
      }
    }
    return { op: this.opView(this.sendService.get(opId)), deviceHoldsPdf };
  }

  retry(opId: string): OpView {
    return this.opView(this.sendService.retry(opId));
  }

  events(limit = 50): ReturnType<Store["listEvents"]> {
    return this.store.listEvents(this.config.accountId, limit);
  }

  deviceEvents(limit = 20): ReturnType<Store["listDeviceEvents"]> {
    return this.store.listDeviceEvents(this.config.accountId, limit);
  }

  close(): void {
    void this.transport.close?.();
    void this.converter.close?.();
    this.store.close();
  }

  async closeAsync(): Promise<void> {
    await this.transport.close?.();
    await this.converter.close?.();
    this.browser.close();
    this.store.close();
  }
}

function parseConversion(json: string | null): ConversionProvenance | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as ConversionProvenance;
  } catch {
    return null;
  }
}

export function createEngine(options: EngineOptions = {}): Engine {
  return new Engine(options);
}

export const SYNC_LEVEL_ORDER = LEVEL_ORDER;
