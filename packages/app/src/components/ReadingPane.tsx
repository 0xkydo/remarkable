import { useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { api } from "../api.js";
import { renderPdfPages, type RenderedPage } from "../pdf.js";
import type { LibraryItem } from "../types.js";
import { SyncBadge } from "./Badges.js";
import { WarningList } from "./ConversionWarnings.js";

export function ReadingPane({ item, onDeviceOpen, onSimulateSync, deviceObservable }: { item: LibraryItem | null; onDeviceOpen: (docId: string) => void; onSimulateSync: () => void; deviceObservable: boolean }): JSX.Element {
  const [pages, setPages] = useState<RenderedPage[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "error" | "ready">("idle");
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState({ loaded: 0, total: 0 });
  const [sourceInfo, setSourceInfo] = useState<{ cached: boolean; bytes: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(700);
  const cancel = useRef({ cancelled: false });

  useEffect(() => {
    const element = containerRef.current;
    if (element === null) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry !== undefined) setWidth(Math.max(360, entry.contentRect.width - 64));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (item === null || item.kind !== "pdf" || item.pdf.hash === null) {
      setPages([]);
      setStatus("idle");
      setSourceInfo(null);
      return;
    }
    const signal = { cancelled: false };
    cancel.current = signal;
    setStatus("loading");
    setError(null);
    setPages([]);
    setProgress({ loaded: 0, total: 0 });
    fetch(api.pdfUrl(item.id))
      .then(async (response) => {
        const cached = response.headers.get("x-remarkable-cached") === "1";
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (signal.cancelled) return;
        setSourceInfo({ cached, bytes: bytes.byteLength });
        setStatus("ready");
        await renderPdfPages(bytes, {
          targetWidth: width,
          signal,
          onPage: (page, total) => {
            if (signal.cancelled) return;
            setPages((previous) => [...previous, page]);
            setProgress({ loaded: page.index, total });
          },
        });
      })
      .catch((cause: unknown) => {
        if (signal.cancelled) return;
        setStatus("error");
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      signal.cancelled = true;
    };

  }, [item?.id, item?.pdf.hash]);

  if (item === null) {
    return (
      <section className="reader-pane reader-empty" ref={containerRef}>
        <div className="reader-placeholder">
          <div className="reader-placeholder-mark">▦</div>
          <h2>Pick a paper</h2>
          <p>PDFs render from the local cache. Opening one fetches it once, by its own content hash.</p>
        </div>
      </section>
    );
  }

  const authors = Array.isArray(item.authors?.authors) ? item.authors?.authors : [];

  return (
    <section className="reader-pane" ref={containerRef}>
      <header className="reader-head">
        <div className="reader-title-block">
          <h2>{item.name}</h2>
          <div className="reader-meta">
            {authors.length > 0 ? <span>{authors.join(", ")}</span> : null}
            {item.authors?.publicationDate !== undefined ? <span>{item.authors.publicationDate}</span> : null}
            {item.pages !== null ? <span>{item.pages} pages</span> : null}
            {item.sizeBytes !== null ? <span>{Math.round(item.sizeBytes / 1024)} KB</span> : null}
            {sourceInfo !== null ? <span className={sourceInfo.cached ? "meta-cached" : "meta-fetched"}>{sourceInfo.cached ? "pdf from cache" : "pdf fetched once"}</span> : null}
          </div>
        </div>
        <div className="reader-actions">
          <SyncBadge evidence={item.sync} />
          {deviceObservable && item.kind === "pdf" ? (
            <>
              <button type="button" className="ghost-button" onClick={onSimulateSync} title="Fixture-only: make the simulated tablet run a sync cycle">
                Tablet sync
              </button>
              <button type="button" className="ghost-button" onClick={() => onDeviceOpen(item.id)} title="Fixture-only: tablet fetches this PDF and opens it">
                Open on tablet
              </button>
            </>
          ) : null}
        </div>
      </header>

      {item.conversion !== null ? (
        <div className="conversion-strip">
          <span className="conversion-tag">html → pdf</span>
          <span className="conversion-detail" title={item.conversion.source}>
            {item.conversion.converter} · {item.conversion.page} · {item.conversion.source}
          </span>
          <WarningList warnings={item.conversion.warnings} compact />
        </div>
      ) : null}
      <div className="evidence-strip">
        <span className={`evidence-level evidence-${item.sync.level}`}>{item.sync.strictDeviceProof ? "device proof" : "no device proof"}</span>
        <span className="evidence-text">{item.sync.detail}</span>
      </div>

      <div className="reader-body">
        {status === "loading" ? <div className="reader-status">Loading PDF…</div> : null}
        {status === "error" ? <div className="reader-status reader-status-error">Could not render: {error}</div> : null}
        {item.kind !== "pdf" ? <div className="reader-status">A folder: pick a document inside it.</div> : null}
        {item.kind === "pdf" && item.pdf.hash === null ? <div className="reader-status">This document has no PDF blob (kind {item.kind}).</div> : null}
        {status === "ready" && progress.total > 0 ? (
          <div className="reader-progress">
            {progress.loaded}/{progress.total} pages rendered
          </div>
        ) : null}
        <div className="reader-pages">
          {pages.map((page) => (
            <figure key={page.index} className="reader-page">
              <img src={page.url} alt={`Page ${page.index}`} width={width} />
              <figcaption>{page.index}</figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}
