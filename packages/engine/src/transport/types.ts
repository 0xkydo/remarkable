import type { CommitRootRequest, RootPointer } from "@remarkable/protocol";

export interface TransportStats {
  readRoot: number;
  readBlob: number;
  writeBlob: number;
  commitRoot: number;
  missingBlobs: number;
  bytesRead: number;
  bytesWritten: number;
}

export interface DeviceSignal {
  seq: number;
  at: number;
  event: string;
  sourceDeviceId: string | null;
  sourceDeviceDesc: string | null;
  docUuid: string | null;
  generation: number | null;
  raw: unknown;
}

/**
 * Device-side observation. A notification or a root read is not device proof;
 * only something that inspects the target tablet can answer these.
 */
export interface DeviceObserver {
  describe(): Promise<{ id: string; name: string }>;
  pollEvents(sinceSeq: number): Promise<DeviceSignal[]>;
  /** true when the device holds these exact PDF bytes; null when unobservable */
  hasPdf(docUuid: string, pdfHash: string): Promise<boolean>;
  /** fixture-only: make the simulated tablet run one sync cycle */
  simulateSync?: () => Promise<void>;
  /** fixture-only: make the simulated tablet fetch and cache a document's PDF */
  openOnDevice?: (docUuid: string) => Promise<void>;
}

/**
 * The whole cloud surface the sync engine needs. Everything above this line is
 * protocol logic that both the fake cloud and live HTTP must satisfy; nothing
 * above it knows which one it is talking to.
 */
export interface CloudTransport {
  readonly kind: "fixture" | "http";
  readRoot(): Promise<RootPointer>;
  readBlob(hash: string, fileName: string): Promise<Uint8Array>;
  writeBlob(hash: string, fileName: string, bytes: Uint8Array): Promise<void>;
  /** generation-checked root write; throws RootConflictError on 409/412 */
  commitRoot(request: CommitRootRequest): Promise<RootPointer>;
  missingBlobs?(hashes: readonly string[]): Promise<string[]>;
  readonly device?: DeviceObserver;
  readonly stats: TransportStats;
  close?(): void | Promise<void>;
}

export function emptyStats(): TransportStats {
  return { readRoot: 0, readBlob: 0, writeBlob: 0, commitRoot: 0, missingBlobs: 0, bytesRead: 0, bytesWritten: 0 };
}
