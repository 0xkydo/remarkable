import type { JSX } from "react";
import type { SyncEvidence } from "../types.js";

const LEVEL_CLASS: Record<string, string> = {
  local: "badge-local",
  uploading: "badge-progress",
  uploaded: "badge-progress",
  publishing: "badge-progress",
  published: "badge-progress",
  "cloud-visible": "badge-cloud",
  "waiting-for-device": "badge-waiting",
  "tablet-sync-observed": "badge-device",
  "device-verified": "badge-verified",
  error: "badge-error",
  stale: "badge-stale",
};

export function SyncBadge({ evidence, compact = false }: { evidence: SyncEvidence; compact?: boolean }): JSX.Element {
  return (
    <span className={`badge ${LEVEL_CLASS[evidence.level] ?? "badge-local"}${compact ? " badge-compact" : ""}`} title={evidence.detail}>
      <span className="badge-dot" aria-hidden />
      {evidence.label}
    </span>
  );
}
