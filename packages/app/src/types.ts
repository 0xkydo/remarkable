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

export interface BrowserStatus {
  phase: "ready" | "missing" | "installing" | "failed";
  installed: boolean;
  source: "app" | "system" | "none";
  channel: string;
  directory: string;
  executablePath: string | null;
  bytesOnDisk: number;
  progress: { bytes: number; approximateBytes: number; fraction: number | null } | null;
  attempts: number;
  error: { code: string; message: string; retryable: boolean } | null;
}

export interface ConversionWarning {
  code: string;
  severity: "info" | "warn" | "error" | string;
  message: string;
}

export interface ConversionSettings {
  page: { preset: string; widthMm: number; heightMm: number; widthCssPx: number; heightCssPx: number };
  marginMm: { topMm: number; rightMm: number; bottomMm: number; leftMm: number };
  viewportCss: { width: number; height: number };
  scale: number;
  readerMode: boolean;
  network: string;
}

export interface ConversionProvenance {
  converter: string;
  input: string;
  source: string;
  finalUrl: string;
  httpStatus?: number;
  sourceBytes: number;
  sourceSha256: string;
  title: string;
  settings: ConversionSettings;
  warnings: ConversionWarning[];
  timings: Record<string, number>;
  pageCount: number | null;
  startedAt: number;
  finishedAt: number;
}

export interface ConversionSummary {
  converter: string;
  source: string;
  page: string;
  warnings: ConversionWarning[];
  pageCount: number | null;
}

export interface Preview {
  previewId: string;
  pdfHash: string;
  pageCount: number | null;
  bytes: number;
  title: string;
  provenance: ConversionProvenance;
  warnings: ConversionWarning[];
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
  conversion: ConversionSummary | null;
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
  conversion: ConversionProvenance | null;
}

export interface Status {
  app: { version: string; startedAt: number; uptimeMs: number };
  mode: "fixture" | "http";
  accountId: string;
  home: string;
  catalog: { rootHash: string | null; generation: number; syncedAt: number | null; stale: boolean; lastError: string | null; items: number; visible: number; hidden: number; requestCount: number };
  device: { observable: boolean; id: string | null; name: string | null; lastEventAt: number | null; lastEvent: string | null };
  ops: { total: number; pending: number; errors: number; cloudVisible: number; deviceVerified: number };
  conversion: { converter: string; queued: number; running: number; completed: number; failed: number };
  tunables: { coldConcurrency: number; pollIntervalMs: number; commitAttempts: number };
}
