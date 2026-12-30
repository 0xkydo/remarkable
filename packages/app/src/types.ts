export type SyncLevel =
  | "local"
  | "uploading"
  | "uploaded"
  | "publishing"
  | "published"
  | "cloud-visible"
  | "waiting-for-device"
  | "tablet-sync-observed"
  | "device-verified"
  | "error"
  | "stale";

export interface SyncEvidence {
  level: SyncLevel;
  label: string;
  detail: string;
  at: number | null;
  strictDeviceProof: boolean;
  source: string;
}

export interface LibraryItem {
  id: string;
  parent: string;
  name: string;
  kind: string;
  fileType: string | null;
  pages: number | null;
  sizeBytes: number | null;
  modifiedAt: number | null;
  createdAt: number | null;
  authors: { authors?: string[]; title?: string; publicationDate?: string } | null;
  origin: string;
  hidden: boolean;
  hiddenReason: string | null;
  pdf: { hash: string | null; cached: boolean };
  sync: SyncEvidence;
  opId: string | null;
}

export interface FolderView {
  id: string;
  parent: string;
  name: string;
  count: number;
}

export interface Library {
  accountId: string;
  rootHash: string | null;
  generation: number;
  syncedAt: number | null;
  stale: boolean;
  lastError: string | null;
  requestCount: number;
  counts: { items: number; visible: number; folders: number; documents: number; hidden: number };
  items: LibraryItem[];
  folders: FolderView[];
}

export interface OpView {
  opId: string;
  docId: string;
  title: string;
  folder: string;
  state: string;
  level: SyncLevel;
  evidence: SyncEvidence;
  attempts: number;
  retryable: boolean;
  createdAt: number;
  updatedAt: number;
  verifiedAt: number | null;
  deviceVerifiedAt: number | null;
  error: { code: string | null; message: string | null } | null;
}

export interface Status {
  app: { version: string; startedAt: number; uptimeMs: number };
  mode: "fixture" | "http";
  accountId: string;
  home: string;
  catalog: { rootHash: string | null; generation: number; syncedAt: number | null; stale: boolean; lastError: string | null; items: number; visible: number; hidden: number; requestCount: number };
  device: { observable: boolean; id: string | null; name: string | null; lastEventAt: number | null; lastEvent: string | null };
  ops: { total: number; pending: number; errors: number; cloudVisible: number; deviceVerified: number };
  tunables: { coldConcurrency: number; pollIntervalMs: number; commitAttempts: number };
}
