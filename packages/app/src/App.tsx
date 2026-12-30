import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import { api } from "./api.js";
import type { FolderView, Library, LibraryItem, OpView, Status } from "./types.js";
import { PaperList } from "./components/PaperList.js";
import { ReadingPane } from "./components/ReadingPane.js";
import { Sidebar } from "./components/Sidebar.js";
import { StatusBar } from "./components/StatusBar.js";
import { HtmlDialog } from "./components/HtmlDialog.js";

const POLL_MS = 2000;

export default function App(): JSX.Element {
  const [status, setStatus] = useState<Status | null>(null);
  const [library, setLibrary] = useState<Library | null>(null);
  const [ops, setOps] = useState<OpView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [showHtmlDialog, setShowHtmlDialog] = useState(false);
  /** the one operation whose live status drives both its row and the toast */
  const [focusOp, setFocusOp] = useState<{ opId: string; title: string; folder: string; lastLevel: string | null } | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [firstPaintMs, setFirstPaintMs] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const startedAt = useRef(performance.now());

  const notify = useCallback((message: string, holdMs = 4200) => {
    setToast(message);
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), holdMs);
  }, []);

  const folderName = useCallback(
    (folderId: string): string =>
      folderId === "" ? "the library root" : (library?.folders.find((candidate) => candidate.id === folderId)?.name ?? "the library"),
    [library],
  );

  /**
   * One live operation status: the toast is derived from the operation's own
   * evidence on every poll, so it moves uploading → in cloud → tablet synced and
   * never keeps saying "uploading" after the row already says tablet-synced.
   */
  useEffect(() => {
    if (focusOp === null) return;
    const op = ops.find((candidate) => candidate.opId === focusOp.opId);
    if (op === undefined) return;
    const destination = folderName(focusOp.folder);
    const settled = op.level === "device-verified" || op.level === "tablet-sync-observed" || op.level === "waiting-for-device" || op.level === "error";
    if (op.level === "error") {
      notify(`Upload of “${op.title}” failed — ${op.error?.message ?? "see the operation list"}`, 7000);
      setFocusOp(null);
      return;
    }
    if (op.level === focusOp.lastLevel) return;
    const sentence =
      op.level === "tablet-sync-observed"
        ? `Sent to ${destination} — the tablet synced it`
        : op.level === "device-verified"
          ? `Sent to ${destination} — verified on the tablet`
          : op.level === "waiting-for-device"
            ? `Sent to ${destination} — waiting for the tablet`
            : op.level === "cloud-visible"
              ? `Sent to ${destination} — in the cloud, waiting for the tablet`
              : `Sent to ${destination} — ${op.evidence.label.toLowerCase()}`;
    notify(sentence, settled ? 5200 : 3600);
    setFocusOp({ ...focusOp, lastLevel: op.level, title: op.title });
    if (op.level === "device-verified") setFocusOp(null);
  }, [ops, focusOp, folderName, notify]);

  const loadLibrary = useCallback(async (includeHidden: boolean) => {
    const result = await api.library(includeHidden);
    setLibrary(result.library);
    setEngineError(null);
    setConnected(true);
    setFirstPaintMs((current) => current ?? performance.now() - startedAt.current);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const tick = async (): Promise<void> => {
      try {
        const [libraryResult, opsResult, statusResult] = await Promise.all([api.library(showHidden), api.ops(), api.status()]);
        if (cancelled) return;
        setLibrary(libraryResult.library);
        setOps(opsResult.ops);
        setStatus(statusResult.status);
        setConnected(true);
        setEngineError(null);
        setFirstPaintMs((current) => current ?? performance.now() - startedAt.current);
      } catch (error) {
        if (cancelled) return;
        setConnected(false);
        setEngineError(error instanceof Error ? error.message : String(error));
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [showHidden]);

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    setRefreshing(true);
    api
      .refresh(false)
      .then((result) => {
        if (cancelled) return;
        if (result.outcome.error !== undefined) notify(`refresh: ${result.outcome.error}`);
        return loadLibrary(showHidden);
      })
      .catch((error: unknown) => {
        if (!cancelled) notify(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setRefreshing(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  const items = library?.items ?? [];
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((item) => {
      if (!showHidden && item.hidden) return false;
      if (selectedFolder !== null && item.parent !== selectedFolder && item.id !== selectedFolder) return false;
      if (needle !== "") {
        // authors and the synced title are part of what a person searches for
        const haystack = [item.name, item.authors?.title ?? "", ...(item.authors?.authors ?? [])].join(" ").toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
  }, [items, query, selectedFolder, showHidden]);

  const selected = useMemo(() => filtered.find((item) => item.id === selectedId) ?? items.find((item) => item.id === selectedId) ?? null, [filtered, items, selectedId]);

  useEffect(() => {
    if (selectedId === null) {
      const first = filtered.find((item) => item.kind === "pdf");
      if (first !== undefined) setSelectedId(first.id);
    }
  }, [filtered, selectedId]);

  const onSelect = (item: LibraryItem): void => {
    setSelectedId(item.id);
    if (item.kind === "folder") setSelectedFolder(item.id);
  };

  const upload = useCallback(
    async (files: FileList | File[]) => {
      for (const file of Array.from(files)) {
        if (!/\.pdf$/i.test(file.name)) {
          notify(`${file.name} is not a PDF`);
          continue;
        }
        try {
          const folderName = selectedFolder !== null ? (library?.folders.find((folder) => folder.id === selectedFolder)?.name ?? undefined) : undefined;
          const { op } = await api.upload(file, folderName);
          notify(`Added ${file.name} — ${op.evidence.label.toLowerCase()}`);
          setSelectedId(op.docId);
          await loadLibrary(showHidden);
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [library, loadLibrary, notify, selectedFolder, showHidden],
  );

  useEffect(() => {
    const onDragOver = (event: DragEvent): void => {
      event.preventDefault();
      setDragging(true);
    };
    const onDragLeave = (event: DragEvent): void => {
      if (event.relatedTarget === null) setDragging(false);
    };
    const onDrop = (event: DragEvent): void => {
      event.preventDefault();
      setDragging(false);
      if (event.dataTransfer?.files !== undefined) void upload(event.dataTransfer.files);
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [upload]);

  const folders: FolderView[] = library?.folders ?? [];
  const counts = library?.counts ?? { visible: 0, documents: 0, folders: 0, hidden: 0 };

  return (
    <div className="app">
      <header className="top-bar">
        <div className="brand">
          <span className="brand-mark">▦</span>
          <span className="brand-name">REMARKABLE</span>
          <span className={`mode-chip mode-${status?.mode ?? "fixture"}`}>{status?.mode === "http" ? "account" : "fixture demo"}</span>
        </div>
        <div className="top-actions">
          <input className="search" placeholder="Filter by title or author" value={query} onChange={(event) => setQuery(event.target.value)} spellCheck={false} />
          <button
            type="button"
            className="ghost-button"
            onClick={() => {
              setRefreshing(true);
              api
                .refresh(true)
                .then((result) => notify(`${result.outcome.changed ? "Reconciled changes" : "No change"} · ${result.outcome.requests} request(s) · ${result.outcome.durationMs}ms`))
                .catch((error: unknown) => notify(error instanceof Error ? error.message : String(error)))
                .finally(() => setRefreshing(false));
            }}
            title="Reconcile once, now"
          >
            {refreshing ? "Syncing…" : "Refresh"}
          </button>
          <button type="button" className="ghost-button" onClick={() => setShowHtmlDialog(true)} title="Convert an HTML page or article to PDF and send it">
            Add HTML
          </button>
          <button type="button" className="primary-button" onClick={() => fileInput.current?.click()} title="Add a PDF">
            Add PDF
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="application/pdf"
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files !== null) void upload(event.target.files);
              event.target.value = "";
            }}
          />
        </div>
      </header>

      {engineError !== null ? (
        <div className="engine-banner">
          <strong>Engine not reachable.</strong> {engineError}
          <span className="muted"> Start it with <code>remarkable serve</code> (fixture demo needs no account).</span>
        </div>
      ) : null}

      <main className="layout">
        <Sidebar
          folders={folders}
          counts={counts}
          selectedFolder={selectedFolder}
          onSelectFolder={(folder) => setSelectedFolder(folder)}
          showHidden={showHidden}
          onToggleHidden={() => setShowHidden((value) => !value)}
        />
        <PaperList
          items={filtered}
          selectedId={selectedId}
          onSelect={onSelect}
          query={query}
          emptyHint={connected ? "Nothing matches this view." : "Waiting for the local engine."}
        />
        <ReadingPane
          item={selected}
          deviceObservable={status?.device.observable === true}
          onDeviceOpen={(docId) => {
            void api
              .deviceOpen(docId)
              .then(() => notify("Simulated tablet opened the paper"))
              .catch((error: unknown) => notify(error instanceof Error ? error.message : String(error)));
          }}
          onSimulateSync={() => {
            void api
              .deviceSync()
              .then((result) => notify(`Simulated tablet synced · ${result.newEvents} event(s)`))
              .catch((error: unknown) => notify(error instanceof Error ? error.message : String(error)));
          }}
        />
      </main>

      <StatusBar
        status={status}
        ops={ops}
        refreshInFlight={refreshing}
        onRetry={(opId) => {
          void api
            .retry(opId)
            .then(() => notify("Retrying upload"))
            .catch((error: unknown) => notify(error instanceof Error ? error.message : String(error)));
        }}
      />

      {firstPaintMs !== null && library !== null ? (
        <div className="perf-chip" title="Time from page load to the first rendered catalog from the local engine">
          first list {(firstPaintMs / 1000).toFixed(2)}s · {library.counts.visible} titles
        </div>
      ) : null}

      {dragging ? (
        <div className="drop-overlay">
          <div className="drop-card">
            <div className="drop-mark">⇩</div>
            <h2>Drop PDFs to send</h2>
            <p>They appear in the list immediately as Local, then upload in the background.</p>
          </div>
        </div>
      ) : null}

      {showHtmlDialog ? (
        <HtmlDialog
          folders={folders}
          defaultFolder={selectedFolder}
          onClose={() => setShowHtmlDialog(false)}
          onNotify={notify}
          onSent={(op) => {
            setShowHtmlDialog(false);
            setSelectedId(op.docId);
            setFocusOp({ opId: op.opId, title: op.title, folder: op.folder, lastLevel: null });
            void loadLibrary(showHidden);
          }}
        />
      ) : null}

      {toast !== null ? <div className="toast">{toast}</div> : null}
    </div>
  );
}
