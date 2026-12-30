import { useRef } from "react";
import type { JSX } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { LibraryItem } from "../types.js";
import { SyncBadge } from "./Badges.js";
import { WarningList } from "./ConversionWarnings.js";

const relative = (at: number | null): string => {
  if (at === null) return "—";
  const delta = Date.now() - at;
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 60) return `${days}d`;
  return new Date(at).toISOString().slice(0, 10);
};

export interface PaperListProps {
  items: LibraryItem[];
  selectedId: string | null;
  onSelect: (item: LibraryItem) => void;
  query: string;
  emptyHint: string;
}

export function PaperList({ items, selectedId, onSelect, query, emptyHint }: PaperListProps): JSX.Element {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 46,
    overscan: 12,
  });

  return (
    <section className="list-pane">
      <div className="list-head">
        <span className="col-name">Title</span>
        <span className="col-kind">Kind</span>
        <span className="col-pages">Pages</span>
        <span className="col-modified">Modified</span>
        <span className="col-state">State</span>
      </div>
      <div className="list-scroll" ref={parentRef}>
        {items.length === 0 ? (
          <div className="list-empty">
            <p>{emptyHint}</p>
            {query === "" ? <p className="muted">Drop a PDF here, or press Add.</p> : null}
          </div>
        ) : (
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const item = items[virtualRow.index]!;
              return (
                <div
                  key={item.id}
                  className={`list-row${selectedId === item.id ? " list-row-active" : ""}${item.hidden ? " list-row-hidden" : ""}`}
                  style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${virtualRow.start}px)` }}
                  onClick={() => onSelect(item)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") onSelect(item);
                  }}
                >
                  <span className="col-name">
                    <span className={`glyph glyph-${item.kind}`} aria-hidden>
                      {item.kind === "folder" ? "▤" : "▦"}
                    </span>
                    <span className="name-text">{item.name}</span>
                    {item.origin === "local" ? <span className="tag-local">local</span> : null}
                    {item.pdf.cached ? <span className="tag-cache" title="PDF bytes cached locally">cached</span> : null}
                    {item.conversion !== null && item.conversion.warnings.length > 0 ? <WarningList warnings={item.conversion.warnings} compact /> : null}
                    {item.conversion !== null ? <span className="tag-html" title={`Converted from ${item.conversion.source} at ${item.conversion.page}`}>html</span> : null}
                  </span>
                  <span className="col-kind">{item.kind}</span>
                  <span className="col-pages">{item.pages ?? "—"}</span>
                  <span className="col-modified">{relative(item.modifiedAt)}</span>
                  <span className="col-state">
                    <SyncBadge evidence={item.sync} compact />
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
