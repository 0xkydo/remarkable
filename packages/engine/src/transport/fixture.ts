import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BlobNotFoundError,
  RootConflictError,
  findEntry,
  parseIndex,
  parseRootPointer,
  sha256,
  type CommitRootRequest,
  type IndexEntry,
  type RootPointer,
} from "@remarkable/protocol";
import { EngineError } from "../errors.js";
import { emptyStats, type CloudTransport, type DeviceObserver, type DeviceSignal, type TransportStats } from "./types.js";

interface CloudFile {
  accountId: string;
  generation: number;
  rootHash: string;
  schemaVersion: number;
  appDeviceId: string;
  createdAt: number;
}

export interface FixtureCloudOptions {
  /** the simulated tablet mirrors new roots when polled; tests turn this off */
  deviceAutoSync?: boolean;
  deviceId?: string;
  deviceName?: string;
  /** milliseconds the simulated tablet waits before mirroring a new root */
  deviceSyncDelayMs?: number;
}

export interface FixtureFaults {
  /** return a transient failure for the next N root reads */
  failReadRoot?: number;
  /** report a generation behind the truth for the next N root reads (forces a CAS conflict) */
  staleGenerationReads?: number;
  /** reject the next N root commits with 412 even when the generation matches */
  forceRootConflicts?: number;
  /** apply the next N root commits, then fail as if the response was lost */
  loseCommitResponses?: number;
  /** fail blob reads for these hashes once each */
  transientBlobMisses?: string[];
  /** advertise these hashes as missing from the account */
  missingHashesAdvisory?: string[];
}

/** A commit that took effect but whose response never arrived. */
export class LostResponseError extends EngineError {
  constructor(what: string) {
    super("TRANSPORT_ERROR", `response for ${what} was lost in transit`, { retryable: true });
    this.name = "LostResponseError";
  }
}

const readJson = <T>(path: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
};

const writeFileAtomic = (path: string, data: string | Uint8Array): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
};

/**
 * Deterministic fake reMarkable cloud, on disk.
 *
 * It implements the same transport contract as live HTTP — generation CAS,
 * immutable blobs verified by hash, root blobs, broadcast events — plus a
 * simulated tablet that mirrors the root and fetches PDFs lazily. The point is
 * that the sync engine above it cannot tell the difference, so nothing here is a
 * domain shortcut the live adapter could not satisfy.
 */
export class FixtureCloud implements CloudTransport {
  readonly kind = "fixture" as const;
  readonly #dir: string;
  readonly stats: TransportStats = emptyStats();
  readonly device: FixtureDevice;
  #faults: FixtureFaults;

  constructor(dir: string, options: FixtureCloudOptions = {}) {
    this.#dir = dir;
    mkdirSync(join(dir, "blobs"), { recursive: true });
    mkdirSync(join(dir, "device", "pdfs"), { recursive: true });
    this.#faults = readJson<FixtureFaults>(join(dir, "faults.json")) ?? {};
    this.device = new FixtureDevice(this, join(dir, "device"), options);
  }

  setFaults(faults: FixtureFaults): void {
    this.#faults = { ...faults };
  }

  get faults(): FixtureFaults {
    return this.#faults;
  }

  get dir(): string {
    return this.#dir;
  }

  #cloud(): CloudFile {
    const state = readJson<CloudFile>(join(this.#dir, "cloud.json"));
    if (state === undefined) {
      throw new EngineError("ROOT_UNREADABLE", `fixture cloud at ${this.#dir} is not seeded`);
    }
    return state;
  }

  #saveCloud(state: CloudFile): void {
    writeFileAtomic(join(this.#dir, "cloud.json"), JSON.stringify(state, null, 2));
  }

  blobPath(hash: string): string {
    return join(this.#dir, "blobs", hash.slice(0, 2), hash);
  }

  async readRoot(): Promise<RootPointer> {
    this.stats.readRoot += 1;
    if ((this.#faults.failReadRoot ?? 0) > 0) {
      this.#faults.failReadRoot = (this.#faults.failReadRoot ?? 0) - 1;
      throw new EngineError("TRANSPORT_ERROR", "GET /sync/v4/root failed with 503 (injected)", { retryable: true });
    }
    const cloud = this.#cloud();
    let generation = cloud.generation;
    if ((this.#faults.staleGenerationReads ?? 0) > 0) {
      this.#faults.staleGenerationReads = (this.#faults.staleGenerationReads ?? 0) - 1;
      generation = Math.max(0, generation - 1);
    }
    return parseRootPointer({
      hash: cloud.rootHash,
      generation,
      schemaVersion: cloud.schemaVersion,
      ...(this.#faults.missingHashesAdvisory === undefined ? {} : { missingHashes: this.#faults.missingHashesAdvisory }),
    });
  }

  async readBlob(hash: string, fileName: string): Promise<Uint8Array> {
    this.stats.readBlob += 1;
    const misses = this.#faults.transientBlobMisses;
    if (misses !== undefined && misses.includes(hash)) {
      this.#faults.transientBlobMisses = misses.filter((candidate) => candidate !== hash);
      throw new EngineError("TRANSPORT_ERROR", `GET /sync/v3/files/${hash.slice(0, 8)}… returned 503 (injected)`, { retryable: true });
    }
    const path = this.blobPath(hash);
    if (!existsSync(path)) {
      throw new BlobNotFoundError(hash, fileName);
    }
    const bytes = new Uint8Array(readFileSync(path));
    this.stats.bytesRead += bytes.byteLength;
    return bytes;
  }

  async writeBlob(hash: string, fileName: string, bytes: Uint8Array): Promise<void> {
    this.stats.writeBlob += 1;
    this.stats.bytesWritten += bytes.byteLength;
    const actual = sha256(bytes);
    if (actual !== hash) {
      throw new EngineError("BLOB_HASH_MISMATCH", `upload of ${fileName} claimed ${hash} but hashed to ${actual}`);
    }
    const path = this.blobPath(hash);
    if (existsSync(path)) return;
    writeFileAtomic(path, bytes);
  }

  async commitRoot(request: CommitRootRequest): Promise<RootPointer> {
    this.stats.commitRoot += 1;
    if ((this.#faults.forceRootConflicts ?? 0) > 0) {
      this.#faults.forceRootConflicts = (this.#faults.forceRootConflicts ?? 0) - 1;
      throw new RootConflictError(412, "injected conflict");
    }
    const cloud = this.#cloud();
    if (request.generation !== cloud.generation) {
      throw new RootConflictError(412, `generation ${request.generation} != ${cloud.generation}`);
    }
    if (!existsSync(this.blobPath(request.hash))) {
      throw new EngineError("BLOB_MISSING", "the root index blob was never uploaded", { retryable: true });
    }
    const nextGeneration = cloud.generation + 1;
    this.#saveCloud({ ...cloud, generation: nextGeneration, rootHash: request.hash });
    if (request.broadcast) {
      appendEvent(join(this.#dir, "events.jsonl"), {
        event: "SyncComplete",
        sourceDeviceID: cloud.appDeviceId,
        sourceDeviceDesc: "REMARKABLE app",
        generation: nextGeneration,
        at: Date.now(),
      });
    }
    const result = parseRootPointer({ hash: request.hash, generation: nextGeneration, schemaVersion: cloud.schemaVersion });
    if ((this.#faults.loseCommitResponses ?? 0) > 0) {
      this.#faults.loseCommitResponses = (this.#faults.loseCommitResponses ?? 0) - 1;
      throw new LostResponseError("PUT /sync/v3/root");
    }
    return result;
  }

  async missingBlobs(hashes: readonly string[]): Promise<string[]> {
    this.stats.missingBlobs += 1;
    return hashes.filter((hash) => !existsSync(this.blobPath(hash)));
  }

  /** Parse the root index this cloud currently points at. */
  readRootEntries(): { entries: IndexEntry[]; generation: number; rootHash: string; schemaVersion: number } {
    const cloud = this.#cloud();
    if (cloud.rootHash === "") return { entries: [], generation: cloud.generation, rootHash: "", schemaVersion: cloud.schemaVersion };
    const bytes = readFileSync(this.blobPath(cloud.rootHash));
    const parsed = parseIndex(bytes.toString("utf8"));
    return { entries: parsed.entries, generation: cloud.generation, rootHash: cloud.rootHash, schemaVersion: cloud.schemaVersion };
  }

  readItemIndex(documentId: string): IndexEntry[] {
    const { entries } = this.readRootEntries();
    const item = findEntry(entries, documentId);
    if (item === undefined) throw new EngineError("NOT_FOUND", `document ${documentId} is not in the fixture root`);
    const bytes = readFileSync(this.blobPath(item.hash));
    return parseIndex(bytes.toString("utf8")).entries;
  }

  close(): void {
    // nothing held open
  }
}

function appendEvent(path: string, event: Record<string, unknown>): void {
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const seq = existing.split("\n").filter((line) => line.trim() !== "").length + 1;
  const line = JSON.stringify({ seq, ...event }) + "\n";
  writeFileSync(path, existing + line);
}

interface DeviceState {
  deviceId: string;
  deviceName: string;
  mirroredGeneration: number;
  docs: Record<string, { itemHash: string; pdfHash: string | null; hasPdf: boolean; mirroredAt: number }>;
}

/** A simulated tablet: mirrors the tree, fetches PDFs lazily, reports SyncComplete. */
export class FixtureDevice implements DeviceObserver {
  readonly #cloud: FixtureCloud;
  readonly #dir: string;
  readonly #options: FixtureCloudOptions;
  #pendingSince: number | null = null;

  constructor(cloud: FixtureCloud, dir: string, options: FixtureCloudOptions = {}) {
    this.#cloud = cloud;
    this.#dir = dir;
    this.#options = options;
    mkdirSync(join(dir, "pdfs"), { recursive: true });
  }

  #state(): DeviceState {
    const state = readJson<DeviceState>(join(this.#dir, "state.json"));
    return (
      state ?? {
        deviceId: this.#options.deviceId ?? "fixture-device-paper-pro-1",
        deviceName: this.#options.deviceName ?? "reMarkable Paper Pro",
        mirroredGeneration: 0,
        docs: {},
      }
    );
  }

  #saveState(state: DeviceState): void {
    writeFileAtomic(join(this.#dir, "state.json"), JSON.stringify(state, null, 2));
  }

  async describe(): Promise<{ id: string; name: string }> {
    const state = this.#state();
    return { id: state.deviceId, name: state.deviceName };
  }

  async pollEvents(sinceSeq: number): Promise<DeviceSignal[]> {
    const state = this.#state();
    await this.#maybeAutoSync(state);
    const path = join(this.#cloud.dir, "events.jsonl");
    if (!existsSync(path)) return [];
    const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
    const signals: DeviceSignal[] = [];
    for (const line of lines) {
      const raw = JSON.parse(line) as { seq: number; event: string; sourceDeviceID?: string; sourceDeviceDesc?: string; id?: string; generation?: number; at?: number };
      if (raw.seq <= sinceSeq) continue;
      if (raw.sourceDeviceID !== state.deviceId) continue;
      signals.push({
        seq: raw.seq,
        at: raw.at ?? Date.now(),
        event: raw.event,
        sourceDeviceId: raw.sourceDeviceID ?? null,
        sourceDeviceDesc: raw.sourceDeviceDesc ?? null,
        docUuid: raw.id ?? null,
        generation: raw.generation ?? null,
        raw,
      });
    }
    return signals;
  }

  async #maybeAutoSync(state: DeviceState): Promise<void> {
    if (this.#options.deviceAutoSync === false) return;
    if (!existsSync(join(this.#cloud.dir, "cloud.json"))) return;
    const cloud = readJson<CloudFile>(join(this.#cloud.dir, "cloud.json"));
    if (cloud === undefined) return;
    if (cloud.generation <= state.mirroredGeneration) {
      this.#pendingSince = null;
      return;
    }
    const delay = this.#options.deviceSyncDelayMs ?? 0;
    if (delay > 0) {
      this.#pendingSince ??= Date.now();
      if (Date.now() - this.#pendingSince < delay) return;
    }
    this.#pendingSince = null;
    await this.simulateSync();
  }

  async simulateSync(): Promise<void> {
    const state = this.#state();
    const { entries, generation } = this.#cloud.readRootEntries();
    for (const entry of entries) {
      const bytes = readFileSync(this.#cloud.blobPath(entry.hash));
      const itemEntries = parseIndex(bytes.toString("utf8")).entries;
      const pdfEntry = itemEntries.find((candidate) => candidate.id.endsWith(".pdf"));
      const previous = state.docs[entry.id];
      state.docs[entry.id] = {
        itemHash: entry.hash,
        pdfHash: pdfEntry?.hash ?? null,
        hasPdf: previous?.hasPdf === true && previous.pdfHash === (pdfEntry?.hash ?? null),
        mirroredAt: Date.now(),
      };
    }
    state.mirroredGeneration = generation;
    state.deviceName = state.deviceName ?? "reMarkable Paper Pro";
    this.#saveState(state);
    appendEvent(join(this.#cloud.dir, "events.jsonl"), {
      event: "SyncComplete",
      sourceDeviceID: state.deviceId,
      sourceDeviceDesc: state.deviceName,
      generation,
      at: Date.now(),
    });
  }

  async openOnDevice(docUuid: string): Promise<void> {
    const state = this.#state();
    const itemEntries = this.#cloud.readItemIndex(docUuid);
    const pdfEntry = itemEntries.find((candidate) => candidate.id.endsWith(".pdf"));
    if (pdfEntry === undefined) throw new EngineError("NOT_FOUND", `document ${docUuid} has no PDF blob`);
    const bytes = readFileSync(this.#cloud.blobPath(pdfEntry.hash));
    writeFileAtomic(join(this.#dir, "pdfs", `${docUuid}.pdf`), bytes);
    state.docs[docUuid] = {
      itemHash: state.docs[docUuid]?.itemHash ?? "",
      pdfHash: pdfEntry.hash,
      hasPdf: true,
      mirroredAt: Date.now(),
    };
    this.#saveState(state);
    appendEvent(join(this.#cloud.dir, "events.jsonl"), {
      event: "SyncComplete",
      sourceDeviceID: state.deviceId,
      sourceDeviceDesc: state.deviceName,
      id: docUuid,
      generation: state.mirroredGeneration,
      at: Date.now(),
    });
  }

  async hasPdf(docUuid: string, pdfHash: string): Promise<boolean> {
    const state = this.#state();
    const doc = state.docs[docUuid];
    if (doc === undefined || doc.hasPdf !== true || doc.pdfHash !== pdfHash) return false;
    const path = join(this.#dir, "pdfs", `${docUuid}.pdf`);
    if (!existsSync(path)) return false;
    return statSync(path).size > 0;
  }
}
