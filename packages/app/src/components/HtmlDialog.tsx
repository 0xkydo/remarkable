import { useCallback, useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { ApiError, api } from "../api.js";
import { renderPdfPages, type RenderedPage } from "../pdf.js";
import type { BrowserStatus, ConversionProvenance, FolderView, Preview } from "../types.js";
import { WarningList, canHideText, hasErrors, shortWarningLabel, warningSentence } from "./ConversionWarnings.js";

type SourceTab = "url" | "file" | "paste";

export interface HtmlDialogProps {
  folders: FolderView[];
  defaultFolder: string | null;
  onClose: () => void;
  onNotify: (message: string) => void;
  /** the operation the preview became, so one live status drives the toast and the row */
  onSent: (op: { opId: string; docId: string; title: string; folder: string }) => void;
}

const PAGE_PRESETS = [
  { id: "rm-2", label: "rm-2 — tablet page (default)", hint: "157.7×210.4 mm, the reMarkable 1/2 screen. Text keeps its size on the tablet, so wide layouts run past the edge." },
  { id: "a4", label: "A4 — more room for wide or math content", hint: "210×297 mm. The tablet shows it scaled down, but nothing is cut off." },
  { id: "rm-paper-pro", label: "Paper Pro page", hint: "179.8×239.7 mm, the Paper Pro screen." },
  { id: "letter", label: "US Letter", hint: "215.9×279.4 mm, for printing what you send." },
];

function folderName(folders: FolderView[], folder: string): string {
  if (folder === "") return "the library root";
  return folders.find((candidate) => candidate.id === folder)?.name ?? "the library root";
}

export function HtmlDialog({ folders, defaultFolder, onClose, onSent, onNotify }: HtmlDialogProps): JSX.Element {
  const [tab, setTab] = useState<SourceTab>("url");
  const [url, setUrl] = useState("");
  const [filePath, setFilePath] = useState("");
  const [fileHtml, setFileHtml] = useState("");
  const [pasted, setPasted] = useState("");
  const [page, setPage] = useState("rm-2");
  const [marginMm, setMarginMm] = useState(10);
  const [readerMode, setReaderMode] = useState(false);
  const [folder, setFolder] = useState(defaultFolder ?? "");
  const [busy, setBusy] = useState<null | "converting" | "sending">(null);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<{ code?: string; message: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pages, setPages] = useState<RenderedPage[]>([]);
  const [browser, setBrowser] = useState<BrowserStatus | null>(null);
  const [installing, setInstalling] = useState(false);
  const cancelled = useRef({ cancelled: false });

  const loadBrowser = useCallback(async (): Promise<BrowserStatus | null> => {
    try {
      const result = await api.browser();
      setBrowser(result.browser);
      return result.browser;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    void loadBrowser();
  }, [loadBrowser]);

  useEffect(() => {
    if (!installing) return;
    const timer = window.setInterval(() => {
      void api
        .browser()
        .then((result) => {
          setBrowser(result.browser);
          if (result.browser.installed || result.browser.phase === "failed") setInstalling(false);
        })
        .catch(() => undefined);
    }, 700);
    return () => window.clearInterval(timer);
  }, [installing]);

  // the download is only offered when it is actually needed
  const needsBrowser = browser !== null && !browser.installed;

  const install = async (): Promise<void> => {
    setError(null);
    setInstalling(true);
    try {
      const result = await api.installBrowser();
      setBrowser(result.browser);
      if (result.browser.installed) setInstalling(false);
    } catch (cause) {
      setInstalling(false);
      setError({ code: cause instanceof ApiError ? cause.code ?? undefined : undefined, message: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  useEffect(() => {
    if (busy === null) {
      setElapsed(0);
      return;
    }
    const start = performance.now();
    const timer = window.setInterval(() => setElapsed((performance.now() - start) / 1000), 100);
    return () => window.clearInterval(timer);
  }, [busy]);

  useEffect(() => {
    if (preview === null) return;
    const signal = { cancelled: false };
    cancelled.current = signal;
    setPages([]);
    fetch(api.previewPdfUrl(preview.previewId))
      .then(async (response) => new Uint8Array(await response.arrayBuffer()))
      .then((bytes) =>
        renderPdfPages(bytes, {
          maxPages: 2,
          targetWidth: 420,
          signal,
          onPage: (rendered) => setPages((previous) => [...previous, rendered]),
        }),
      )
      .catch((cause: unknown) => setError({ message: cause instanceof Error ? cause.message : String(cause) }));
    return () => {
      signal.cancelled = true;
    };
  }, [preview]);

  const canConvert = tab === "url" ? url.trim().length > 0 : tab === "file" ? filePath.trim().length > 0 : pasted.trim().length > 0;

  const convert = async (): Promise<void> => {
    setBusy("converting");
    setError(null);
    setPreview(null);
    try {
      const response = await api.convert({
        ...(tab === "url" ? { url: url.trim() } : {}),
        ...(tab === "file" ? { html: fileHtml } : {}),
        ...(tab === "paste" ? { html: pasted } : {}),
        page,
        marginMm,
        readerMode,
      });
      setPreview(response.preview);
      if (hasErrors(response.preview.warnings)) onNotify("Converted with errors — check the warnings before sending");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const code = cause instanceof ApiError ? cause.code : /^([A-Z_]+):/.exec(message)?.[1] ?? null;
      setError({ ...(code === null ? {} : { code }), message });
      if (code === "BROWSER_MISSING") await loadBrowser();
    } finally {
      setBusy(null);
    }
  };

  const send = async (): Promise<void> => {
    if (preview === null) return;
    setBusy("sending");
    setError(null);
    try {
      const response = await api.sendPreview(preview.previewId, folder === "" ? undefined : folder, preview.title);
      onSent({ opId: response.op.opId, docId: response.op.docId, title: response.op.title, folder: response.op.folder });
    } catch (cause) {
      setError({ message: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(null);
    }
  };

  const provenance: ConversionProvenance | null = preview?.provenance ?? null;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Add HTML">
      <div className="modal">
        <header className="modal-head">
          <h2>Add HTML</h2>
          <button type="button" className="ghost-button" onClick={onClose}>Close</button>
        </header>

        <div className="modal-tabs">
          {(["url", "file", "paste"] as SourceTab[]).map((candidate) => (
            <button key={candidate} type="button" className={`tab${tab === candidate ? " tab-active" : ""}`} onClick={() => { setTab(candidate); setPreview(null); setError(null); }}>
              {candidate === "url" ? "URL" : candidate === "file" ? "Local file" : "Paste HTML"}
            </button>
          ))}
        </div>

        <div className="modal-body">
          {tab === "url" ? (
            <label className="field">
              <span>Page URL</span>
              <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.org/paper" spellCheck={false} />
            </label>
          ) : null}
          {tab === "file" ? (
            <label className="field">
              <span>HTML file path (on this machine)</span>
              <div className="field-row">
                <input value={filePath} onChange={(event) => setFilePath(event.target.value)} placeholder="/Users/you/article.html" spellCheck={false} />
                <input
                  type="file"
                  accept="text/html,.html,.htm"
                  hidden
                  id="html-file-input"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file === undefined) return;
                    setFilePath(file.name);
                    void file.text().then((text) => {
                      setFileHtml(text);
                      onNotify(`${file.name} loaded into the converter (relative assets resolve only from the server path)`);
                    });
                  }}
                />
                <button type="button" className="ghost-button" onClick={() => document.getElementById("html-file-input")?.click()}>Choose…</button>
              </div>
            </label>
          ) : null}
          {tab === "paste" ? (
            <label className="field">
              <span>HTML</span>
              <textarea value={pasted} onChange={(event) => setPasted(event.target.value)} rows={8} spellCheck={false} />
            </label>
          ) : null}

          <div className="field-grid">
            <label className="field field-wide">
              <span>Page box</span>
              <select value={page} onChange={(event) => setPage(event.target.value)}>
                {PAGE_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>{preset.label}</option>
                ))}
              </select>
              <span className="field-hint">{PAGE_PRESETS.find((preset) => preset.id === page)?.hint}</span>
            </label>
            <label className="field">
              <span>Margin (mm)</span>
              <input type="number" min={0} max={40} value={marginMm} onChange={(event) => setMarginMm(Number(event.target.value))} />
            </label>
            <label className="field field-check">
              <span>Reader mode</span>
              <input type="checkbox" checked={readerMode} onChange={(event) => setReaderMode(event.target.checked)} />
            </label>
            <label className="field">
              <span>Send to folder</span>
              <select value={folder} onChange={(event) => setFolder(event.target.value)}>
                <option value="">Library root</option>
                {folders.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
                ))}
              </select>
            </label>
          </div>

          {needsBrowser ? (
            <div className={`browser-setup${browser?.phase === "failed" ? " browser-setup-failed" : ""}`}>
              <div className="browser-setup-head">
                <strong>{browser?.phase === "failed" ? "The browser download did not finish" : "One-time download: the browser that prints HTML"}</strong>
                <span className="muted">
                  {browser?.installed
                    ? ""
                    : "HTML conversion needs its own Chromium (about 130 MB to download, 210 MB on disk). PDFs never need it, and it is kept inside the app."}
                </span>
              </div>
              {installing || browser?.phase === "installing" ? (
                <div className="browser-progress">
                  <div className="browser-progress-track">
                    <div
                      className="browser-progress-fill"
                      style={{ width: `${Math.min(100, Math.round(((browser?.progress?.fraction ?? 0) * 100)))}%` }}
                    />
                  </div>
                  <span className="muted">
                    downloading… {Math.round((browser?.progress?.bytes ?? browser?.bytesOnDisk ?? 0) / (1024 * 1024))} MB on disk
                  </span>
                </div>
              ) : (
                <div className="browser-setup-actions">
                  <button type="button" className="primary-button" disabled={installing} onClick={() => void install()}>
                    {browser?.phase === "failed" ? "Try the download again" : "Download Chromium (~130 MB)"}
                  </button>
                  <span className="muted">{browser?.error?.message ?? "You can keep using PDFs while it downloads."}</span>
                </div>
              )}
            </div>
          ) : null}

          <div className="modal-actions">
            {preview !== null ? (
              <>
                <button type="button" className="primary-button" disabled={busy !== null || pages.length === 0} onClick={() => void send()}>
                  {busy === "sending" ? "Sending…" : `Send to ${folderName(folders, folder)}`}
                </button>
                <button type="button" className="ghost-button" disabled={busy !== null} onClick={() => void convert()}>
                  {busy === "converting" ? `Converting… ${elapsed.toFixed(1)}s` : "Convert again"}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="primary-button"
                disabled={!canConvert || busy !== null || browser?.installed === false}
                onClick={() => void convert()}
              >
                {busy === "converting" ? `Converting… ${elapsed.toFixed(1)}s` : "Convert"}
              </button>
            )}
            {busy === "converting" ? <span className="modal-hint">Chromium is rendering the page; one browser is reused for every conversion.</span> : null}
            {preview !== null && busy === null ? <span className="modal-hint">Sending uploads this exact PDF — no second conversion.</span> : null}
          </div>

          {error !== null ? (
            <div className="modal-error">
              <strong>{error.code === "BROWSER_MISSING" ? "the printer browser is not installed yet" : error.code ?? "conversion failed"}</strong>
              <span>{error.message}</span>
            </div>
          ) : null}

          {provenance !== null ? (
            <div className="preview-block">
              <div className="preview-head">
                <div>
                  <div className="preview-title">{preview?.title}</div>
                  <div className="preview-meta">
                    <span>{provenance.settings.page.preset}</span>
                    <span>{provenance.settings.page.widthMm}×{provenance.settings.page.heightMm} mm</span>
                    <span>{provenance.settings.marginMm.topMm} mm margin</span>
                    <span>{preview?.pageCount ?? "?"} pages</span>
                    <span>{Math.round(provenance.timings["totalMs"] ?? 0)} ms</span>
                    <span>{provenance.settings.readerMode ? "reader mode" : "faithful layout"}</span>
                  </div>
                  <div className="preview-source" title={provenance.finalUrl}>{provenance.source}</div>
                </div>
                <div
                  className={`preview-verdict ${canHideText(provenance.warnings) ? "verdict-error" : hasErrors(provenance.warnings) || provenance.warnings.length > 0 ? "verdict-warn" : "verdict-ok"}`}
                  title={warningSentence(provenance.warnings)}
                >
                  {shortWarningLabel(provenance.warnings)}
                </div>
              </div>
              <WarningList warnings={provenance.warnings} />
              <div className="preview-pages">
                {pages.map((rendered) => (
                  <figure key={rendered.index} className="preview-page">
                    <img src={rendered.url} alt={`Preview page ${rendered.index}`} />
                  </figure>
                ))}
                {pages.length === 0 ? <div className="muted">Rendering the preview…</div> : null}
              </div>
              <div className="preview-foot">
                The preview is the exact PDF that will be sent. It is already readable locally, and the upload uses the same journal as a plain PDF.
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
