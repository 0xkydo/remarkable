import type { OpRow } from "./store.js";

/**
 * Every level below is a separate claim with separate evidence. The UI renders
 * these verbatim, so a root read can never be dressed up as device proof.
 */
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
  /** one sentence, safe to show in a tooltip: what we actually observed */
  detail: string;
  at: number | null;
  strictDeviceProof: boolean;
  source: "local-store" | "blob-put" | "root-put" | "root-read" | "device-event" | "device-probe";
}

const LABELS: Record<SyncLevel, string> = {
  local: "Local",
  uploading: "Uploading",
  uploaded: "Uploaded",
  publishing: "Publishing",
  published: "Published",
  "cloud-visible": "In cloud",
  "waiting-for-device": "Waiting for device",
  "tablet-sync-observed": "Tablet synced",
  "device-verified": "On device",
  error: "Error",
  stale: "Stale",
};

export function labelFor(level: SyncLevel): string {
  return LABELS[level];
}

export function levelFromOpState(state: OpRow["state"]): SyncLevel {
  switch (state) {
    case "local":
      return "local";
    case "uploading-blobs":
      return "uploading";
    case "blobs-uploaded":
      return "uploaded";
    case "committing-root":
      return "publishing";
    case "root-committed":
      return "published";
    case "cloud-visible":
      return "cloud-visible";
    case "waiting-for-device":
      return "waiting-for-device";
    case "tablet-sync-observed":
      return "tablet-sync-observed";
    case "device-verified":
      return "device-verified";
    case "error":
      return "error";
    default:
      return "local";
  }
}

export function evidenceFromOp(op: OpRow): SyncEvidence {
  const level = levelFromOpState(op.state);
  const at = op.device_verified_at ?? op.verified_at ?? op.updated_at;
  const detail = (() => {
    switch (level) {
      case "local":
        return "PDF is in the local blob cache; no network call has been made.";
      case "uploading":
        return "Content blobs are being uploaded; each is verified by SHA-256.";
      case "uploaded":
        return `All blobs and the item index were accepted (attempt ${op.attempts + 1}). The root does not reference the document yet.`;
      case "publishing":
        return "A generation-checked root commit is in flight.";
      case "published":
        return `A root PUT was accepted at generation ${op.cloud_generation ?? "?"}. Not yet read back.`;
      case "cloud-visible":
        return `A fresh root read reaches the document and the PDF blob is present (generation ${op.cloud_generation ?? "?"}). This is a cloud claim, not a device claim.`;
      case "waiting-for-device":
        return "In cloud, waiting for a tablet sync event. A tablet that is asleep or offline is pending, not failed.";
      case "tablet-sync-observed":
        return `A tablet-authored SyncComplete was observed${op.cloud_generation === null ? "" : ` at generation ${op.cloud_generation}`}. Tablets fetch PDFs lazily, so this is not proof of the PDF.`;
      case "device-verified":
        return "A device-side probe found the PDF bytes for this document hash on the target tablet.";
      case "error":
        return `${op.last_error_code ?? "ERROR"}: ${op.last_error ?? "unknown error"}${op.retryable === 1 ? " (will retry)" : " (stopped)"}`;
      case "stale":
        return "The cloud root no longer references this document.";
    }
  })();
  const source: SyncEvidence["source"] =
    level === "device-verified" ? "device-probe" : level === "tablet-sync-observed" ? "device-event" : level === "cloud-visible" || level === "waiting-for-device" ? "root-read" : level === "published" ? "root-put" : level === "uploaded" ? "blob-put" : level === "local" ? "local-store" : "local-store";
  return {
    level,
    label: LABELS[level],
    detail,
    at: at === null ? null : at,
    strictDeviceProof: level === "device-verified",
    source,
  };
}

export function cloudItemEvidence(input: { generation: number | null; pdfCached: boolean; syncedAt: number | null }): SyncEvidence {
  return {
    level: "cloud-visible",
    label: LABELS["cloud-visible"],
    detail: `The catalog read at generation ${input.generation ?? "?"} reaches this document. ${input.pdfCached ? "Its PDF bytes are cached locally, so it opens offline." : "Its PDF is fetched on first open."} Presence in the catalog is not device proof.`,
    at: input.syncedAt,
    strictDeviceProof: false,
    source: "root-read",
  };
}

/** Which state an operation is allowed to consider "good enough" for a wait target. */
export const LEVEL_ORDER: readonly SyncLevel[] = [
  "local",
  "uploading",
  "uploaded",
  "publishing",
  "published",
  "cloud-visible",
  "waiting-for-device",
  "tablet-sync-observed",
  "device-verified",
];

export function reachedLevel(current: SyncLevel, target: SyncLevel): boolean {
  const currentIndex = LEVEL_ORDER.indexOf(current);
  const targetIndex = LEVEL_ORDER.indexOf(target);
  if (currentIndex === -1 || targetIndex === -1) return false;
  return currentIndex >= targetIndex;
}
