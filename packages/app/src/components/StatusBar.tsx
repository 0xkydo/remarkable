import type { JSX } from "react";
import type { OpView, Status } from "../types.js";

const relative = (at: number | null): string => {
  if (at === null) return "never";
  const delta = Date.now() - at;
  if (delta < 60_000) return "just now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
};

export function StatusBar({ status, ops, onRetry, refreshInFlight }: { status: Status | null; ops: OpView[]; onRetry: (opId: string) => void; refreshInFlight: boolean }): JSX.Element {
  // only what is still moving: a tablet-synced document is not "in flight", and
  // the status bar must not contradict the row next to it
  const active = new Set(["local", "uploading", "uploaded", "publishing", "published"]);
  const pending = ops.filter((op) => active.has(op.state));
  return (
    <footer className="status-bar">
      <div className="status-left">
        <span className={`dot ${status?.catalog.stale === true ? "dot-warn" : "dot-ok"}`} aria-hidden />
        <span className="status-text">
          {refreshInFlight ? "Refreshing…" : status === null ? "Connecting to the local engine…" : `${status.catalog.visible} papers · generation ${status.catalog.generation}`}
        </span>
        {status !== null ? <span className="status-quiet">synced {relative(status.catalog.syncedAt)} · last reconcile {status.catalog.requestCount} req</span> : null}
        {status?.catalog.lastError != null ? <span className="status-error">{status.catalog.lastError}</span> : null}
      </div>
      <div className="status-right">
        {status !== null && (status.conversion.running > 0 || status.conversion.queued > 0) ? (
          <span className="status-quiet">converting {status.conversion.running}{status.conversion.queued > 0 ? ` +${status.conversion.queued} queued` : ""}</span>
        ) : null}
        {pending.length > 0 ? (
          <span className="status-quiet">{pending.length} upload{pending.length === 1 ? "" : "s"} in flight</span>
        ) : (
          <span className="status-quiet">{ops.length > 0 ? "nothing uploading" : ""}</span>
        )}
        {ops.filter((op) => op.state === "error").slice(0, 2).map((op) => (
          <button key={op.opId} type="button" className="status-retry" onClick={() => onRetry(op.opId)} title={op.error?.message ?? ""}>
            retry {op.title}
          </button>
        ))}
        <span className="status-quiet mono">{status?.accountId ?? "—"}</span>
      </div>
    </footer>
  );
}
