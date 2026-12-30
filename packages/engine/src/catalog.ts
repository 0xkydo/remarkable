import {
  BlobNotFoundError,
  HashMismatchError,
  findEntry,
  isSchemaSupported,
  parseContent,
  parseIndex,
  parseMetadata,
  sha256,
  type IndexEntry,
  type RootPointer,
} from "@remarkable/protocol";
import { EngineError, asEngineError } from "./errors.js";
import type { BlobStore } from "./blobs.js";
import type { ItemRow, OpRow, Store } from "./store.js";
import type { CloudTransport, TransportStats } from "./transport/types.js";
import { cloudItemEvidence, evidenceFromOp, type SyncEvidence } from "./state.js";
import { mapLimit } from "./util.js";

export interface ReconcileOutcome {
  changed: boolean;
  requests: number;
  itemsAdded: number;
  itemsChanged: number;
  itemsRemoved: number;
  itemCount: number;
  generation: number;
  rootHash: string;
  schemaVersion: number | null;
  durationMs: number;
  stale: boolean;
  error?: string;
}

export interface LibraryItemView {
  id: string;
  parent: string;
  name: string;
  kind: string;
  fileType: string | null;
  pages: number | null;
  sizeBytes: number | null;
  modifiedAt: number | null;
  createdAt: number | null;
  tags: unknown;
  authors: unknown;
  origin: string;
  hidden: boolean;
  hiddenReason: string | null;
  pdf: { hash: string | null; cached: boolean };
  sync: SyncEvidence;
  opId: string | null;
  /** provenance of the HTML conversion that produced this PDF, if any */
  conversion: ConversionSummary | null;
}

export interface ConversionSummary {
  converter: string;
  source: string;
  page: string;
  warnings: { code: string; severity: string; message: string }[];
  pageCount: number | null;
}

export interface FolderView {
  id: string;
  parent: string;
  name: string;
  count: number;
}

export interface LibrarySnapshot {
  accountId: string;
  rootHash: string | null;
  generation: number;
  syncedAt: number | null;
  stale: boolean;
  lastError: string | null;
  schemaVersion: number | null;
  requestCount: number;
  counts: { items: number; visible: number; folders: number; documents: number; hidden: number };
  items: LibraryItemView[];
  folders: FolderView[];
}

function conversionSummary(json: string | null): ConversionSummary | null {
  if (json === null) return null;
  try {
    const provenance = JSON.parse(json) as { converter?: unknown; source?: unknown; settings?: { page?: { preset?: unknown } }; warnings?: { code: string; severity: string; message: string }[]; pageCount?: number | null };
    return {
      converter: typeof provenance.converter === "string" ? provenance.converter : "unknown",
      source: typeof provenance.source === "string" ? provenance.source : "",
      page: typeof provenance.settings?.page?.preset === "string" ? provenance.settings.page.preset : "?",
      warnings: Array.isArray(provenance.warnings) ? provenance.warnings.map((warning) => ({ code: warning.code, severity: warning.severity, message: warning.message })) : [],
      pageCount: provenance.pageCount ?? null,
    };
  } catch {
    return null;
  }
}

const totalRequests = (stats: TransportStats): number => stats.readRoot + stats.readBlob + stats.writeBlob + stats.commitRoot + stats.missingBlobs;

export class Catalog {
  constructor(
    private readonly deps: {
      store: Store;
      blobs: BlobStore;
      transport: CloudTransport;
      accountId: string;
      coldConcurrency: number;
      now: () => number;
      retryDelays?: (attempt: number) => Promise<void>;
    },
  ) {}

  async reconcile(options: { force?: boolean; reason?: string } = {}): Promise<ReconcileOutcome> {
    const started = this.deps.now();
    const statsBefore = totalRequests(this.deps.transport.stats);
    const state = this.deps.store.getRootState(this.deps.accountId);
    const finish = (outcome: Partial<ReconcileOutcome> & { changed: boolean; error?: string; stale?: boolean }): ReconcileOutcome => {
      const perCall = this.deps.transport.stats;
      const requests = totalRequests(perCall) - statsBefore;
      const result: ReconcileOutcome = {
        changed: outcome.changed,
        requests,
        itemsAdded: outcome.itemsAdded ?? 0,
        itemsChanged: outcome.itemsChanged ?? 0,
        itemsRemoved: outcome.itemsRemoved ?? 0,
        itemCount: outcome.itemCount ?? 0,
        generation: outcome.generation ?? state.current_generation,
        rootHash: outcome.rootHash ?? state.current_hash ?? "",
        schemaVersion: outcome.schemaVersion ?? null,
        durationMs: this.deps.now() - started,
        stale: outcome.stale ?? false,
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
      };
      this.deps.store.saveRootState({
        ...state,
        last_attempt_at: started,
        last_request_count: requests,
        last_changed_count: (outcome.itemsAdded ?? 0) + (outcome.itemsChanged ?? 0) + (outcome.itemsRemoved ?? 0),
        ...(result.stale ? { last_error: result.error ?? "stale" } : { last_error: null }),
        ...(options.reason === "no-change" ? { synced_at: started } : {}),
      });
      return result;
    };

    let pointer: RootPointer;
    try {
      pointer = await this.deps.transport.readRoot();
    } catch (error) {
      const engineError = asEngineError(error, "ROOT_UNREADABLE");
      this.deps.store.logEvent(this.deps.accountId, "sync.failed", { data: { code: engineError.code, message: engineError.message } });
      return finish({ changed: false, stale: true, error: `${engineError.code}: ${engineError.message}`, rootHash: state.current_hash ?? "", generation: state.current_generation, itemCount: this.deps.store.listItems(this.deps.accountId).length });
    }

    if (!options.force && pointer.hash !== "" && pointer.hash === state.current_hash) {
      this.deps.store.logEvent(this.deps.accountId, "sync.no-change", { data: { generation: pointer.generation, requests: totalRequests(this.deps.transport.stats) - statsBefore } });
      const cached = this.deps.store.getRootSnapshot(this.deps.accountId, pointer.hash);
      const cachedIds = new Set(cached === undefined || cached.payload === "" ? [] : parseIndex(cached.payload).entries.map((entry) => entry.id));
      this.#markOpsMissing(cachedIds, pointer.generation, started);
      this.deps.store.saveRootState({ ...state, last_attempt_at: started, last_error: null, synced_at: started, current_generation: pointer.generation, last_request_count: totalRequests(this.deps.transport.stats) - statsBefore });
      return {
        changed: false,
        requests: totalRequests(this.deps.transport.stats) - statsBefore,
        itemsAdded: 0,
        itemsChanged: 0,
        itemsRemoved: 0,
        itemCount: this.deps.store.listItems(this.deps.accountId).length,
        generation: pointer.generation,
        rootHash: pointer.hash,
        schemaVersion: pointer.schemaVersion,
        durationMs: this.deps.now() - started,
        stale: false,
      };
    }

    if (!isSchemaSupported(pointer)) {
      this.deps.store.saveRootSnapshot({
        account_id: this.deps.accountId,
        root_hash: pointer.hash,
        generation: pointer.generation,
        schema_version: pointer.schemaVersion,
        payload: JSON.stringify(pointer.raw),
        fetched_at: started,
        entry_count: -1,
        parse_state: "unsupported-schema",
        raw_unknown: JSON.stringify(pointer.unknown),
      });
      this.deps.store.logEvent(this.deps.accountId, "sync.unsupported-schema", { data: { schemaVersion: pointer.schemaVersion } });
      return finish({ changed: false, stale: true, error: `UNSUPPORTED_SCHEMA: root reports index schema ${pointer.schemaVersion}; reading is unchanged, writes are blocked`, generation: pointer.generation, rootHash: pointer.hash, schemaVersion: pointer.schemaVersion });
    }

    const existingItems = new Map(this.deps.store.listItems(this.deps.accountId).map((row) => [row.uuid, row]));
    const emptyRoot = pointer.hash === "";
    let entries: IndexEntry[] = [];
    let parseState = "ok";
    let unknownLineCount = 0;
    let rootText = "";

    if (!emptyRoot) {
      let rootBytes: Uint8Array;
      try {
        rootBytes = await this.#readBlobWithRetry(pointer.hash, "root.docSchema");
      } catch (error) {
        const engineError = asEngineError(error, "ROOT_UNREADABLE");
        this.deps.store.logEvent(this.deps.accountId, "sync.root-unreadable", { data: { rootHash: pointer.hash, message: engineError.message } });
        return finish({ changed: false, stale: true, error: `ROOT_UNREADABLE: ${engineError.message}`, generation: pointer.generation, rootHash: pointer.hash, schemaVersion: pointer.schemaVersion });
      }
      if (sha256(rootBytes) !== pointer.hash) {
        return finish({ changed: false, stale: true, error: "ROOT_UNREADABLE: root blob hash did not match the root pointer", generation: pointer.generation, rootHash: pointer.hash, schemaVersion: pointer.schemaVersion });
      }
      rootText = Buffer.from(rootBytes).toString("utf8");
      const parsed = parseIndex(rootText);
      entries = parsed.entries;
      unknownLineCount = parsed.unknownLines.length;
      if (unknownLineCount > 0) parseState = "ok-with-unknown-lines";
    }

    const changedEntries: IndexEntry[] = [];
    for (const entry of entries) {
      const existing = existingItems.get(entry.id);
      if (existing === undefined || existing.item_index_hash !== entry.hash) changedEntries.push(entry);
    }

    const fetchEntry = async (entry: IndexEntry): Promise<ItemRow | undefined> => {
      const previous = existingItems.get(entry.id);
      try {
        const itemBytes = await this.#readBlobWithRetry(entry.hash, `${entry.id}.docSchema`);
        if (sha256(itemBytes) !== entry.hash) throw new HashMismatchError(entry.hash, sha256(itemBytes));
        const itemIndex = parseIndex(Buffer.from(itemBytes).toString("utf8"));
        const metadataEntry = findEntry(itemIndex.entries, `${entry.id}.metadata`);
        const contentEntry = findEntry(itemIndex.entries, `${entry.id}.content`);
        const pdfEntry = findEntry(itemIndex.entries, `${entry.id}.pdf`);
        const metadataBytes = metadataEntry === undefined ? undefined : await this.#readBlobWithRetry(metadataEntry.hash, metadataEntry.id);
        const contentBytes = contentEntry === undefined ? undefined : await this.#readBlobWithRetry(contentEntry.hash, contentEntry.id);
        const metadataText = metadataBytes === undefined ? "{}" : Buffer.from(metadataBytes).toString("utf8");
        const contentText = contentBytes === undefined ? undefined : Buffer.from(contentBytes).toString("utf8");
        const metadata = parseMetadata(metadataText);
        const content = parseContent(contentText);
        const kind = metadata.type === "CollectionType" ? "folder" : content.fileType === "pdf" ? "pdf" : content.fileType ?? "other";
        const trashed = metadata.parent === "trash" || metadata.deleted;
        return {
          account_id: this.deps.accountId,
          uuid: entry.id,
          parent: metadata.parent,
          visible_name: metadata.visibleName,
          item_type: metadata.type ?? "DocumentType",
          file_type: content.fileType ?? null,
          page_count: content.pageCount ?? null,
          size_bytes: pdfEntry?.size ?? content.sizeInBytes ?? null,
          modified_at: metadata.lastModified ?? null,
          created_at: metadata.createdTime ?? null,
          deleted: metadata.deleted ? 1 : 0,
          trashed: trashed ? 1 : 0,
          metadata_hash: metadataEntry?.hash ?? null,
          content_hash: contentEntry?.hash ?? null,
          item_index_hash: entry.hash,
          pdf_hash: pdfEntry?.hash ?? null,
          pdf_size: pdfEntry?.size ?? null,
          metadata_json: metadataText,
          content_json: contentText ?? null,
          unknown_json: JSON.stringify({ metadata: metadata.unknown, content: content.unknown, rootRecord: { type: entry.type, subfiles: entry.subfiles } }),
          root_generation: pointer.generation,
          synced_at: started,
          pdf_cached_at: pdfEntry !== undefined && previous?.pdf_hash === pdfEntry.hash ? (previous.pdf_cached_at ?? null) : pdfEntry !== undefined && this.deps.blobs.has(pdfEntry.hash) ? started : null,
          origin: "cloud",
          conversion_json: previous?.conversion_json ?? null,
        } satisfies ItemRow;
      } catch (error) {
        if (previous !== undefined) {
          this.deps.store.logEvent(this.deps.accountId, "sync.item-stale", { docUuid: entry.id, data: { message: error instanceof Error ? error.message : String(error) } });
          return previous;
        }
        this.deps.store.logEvent(this.deps.accountId, "sync.item-unreadable", { docUuid: entry.id, data: { message: error instanceof Error ? error.message : String(error) } });
        return undefined;
      }
    };

    const fetched = await mapLimit(changedEntries, this.deps.coldConcurrency, fetchEntry);
    const rows = fetched.filter((row): row is ItemRow => row !== undefined);
    const presentIds = new Set(entries.map((entry) => entry.id));
    const removed = [...existingItems.values()].filter((row) => row.origin === "cloud" && !presentIds.has(row.uuid));

    this.deps.store.transaction(() => {
      this.deps.store.saveRootSnapshot({
        account_id: this.deps.accountId,
        root_hash: pointer.hash,
        generation: pointer.generation,
        schema_version: pointer.schemaVersion,
        payload: rootText === "" ? "" : rootText,
        fetched_at: started,
        entry_count: entries.length,
        parse_state: parseState,
        raw_unknown: JSON.stringify({ pointer: pointer.unknown, unknownLines: unknownLineCount }),
      });
      for (const row of rows) this.deps.store.upsertItem(row);
      for (const row of removed) this.deps.store.deleteItem(this.deps.accountId, row.uuid);
      this.deps.store.saveRootState({
        account_id: this.deps.accountId,
        current_hash: pointer.hash,
        current_generation: pointer.generation,
        previous_hash: state.current_hash,
        previous_generation: state.current_generation,
        synced_at: started,
        last_attempt_at: started,
        last_error: null,
        last_request_count: totalRequests(this.deps.transport.stats) - statsBefore,
        last_changed_count: rows.length + removed.length,
      });
    });

    if (!emptyRoot) this.#markOpsMissing(presentIds, pointer.generation, started);

    this.deps.store.logEvent(this.deps.accountId, "sync.changed", {
      data: { generation: pointer.generation, added: rows.length, removed: removed.length, requests: totalRequests(this.deps.transport.stats) - statsBefore },
    });

    return {
      changed: true,
      requests: totalRequests(this.deps.transport.stats) - statsBefore,
      itemsAdded: rows.length,
      itemsChanged: changedEntries.length,
      itemsRemoved: removed.length,
      itemCount: entries.length,
      generation: pointer.generation,
      rootHash: pointer.hash,
      schemaVersion: pointer.schemaVersion,
      durationMs: this.deps.now() - started,
      stale: false,
    };
  }

  /**
   * An upload that the cloud root no longer reaches is stale, not failed: the
   * local copy is still readable, so the badge says stale and the op stops
   * retrying.
   */
  #markOpsMissing(presentIds: ReadonlySet<string>, generation: number, at: number): void {
    for (const op of this.deps.store.listOps(this.deps.accountId, 500)) {
      if (op.state === "error" || op.cloud_generation === null) continue;
      if (presentIds.has(op.doc_uuid)) continue;
      this.deps.store.updateOp(op.op_id, { state: "error", last_error: "the cloud root no longer references this document", last_error_code: "STALE", retryable: 0, updated_at: at });
      this.deps.store.logEvent(this.deps.accountId, "op.stale", { opId: op.op_id, docUuid: op.doc_uuid, data: { generation } });
    }
  }

  async #readBlobWithRetry(hash: string, fileName: string): Promise<Uint8Array> {
    try {
      return await this.deps.transport.readBlob(hash, fileName);
    } catch (error) {
      if (error instanceof BlobNotFoundError) throw error;
      const delay = this.deps.retryDelays;
      if (delay === undefined) throw error;
      await delay(1);
      return await this.deps.transport.readBlob(hash, fileName);
    }
  }

  listLibrary(options: { includeHidden?: boolean } = {}): LibrarySnapshot {
    const state = this.deps.store.getRootState(this.deps.accountId);
    const rows = this.deps.store.listItems(this.deps.accountId);
    const ops = new Map<string, OpRow>();
    for (const op of this.deps.store.listOps(this.deps.accountId, 500)) {
      if (!ops.has(op.doc_uuid)) ops.set(op.doc_uuid, op);
    }
    const byId = new Map(rows.map((row) => [row.uuid, row]));

    const reachableFromRoot = new Set<string>();
    const walk = (parent: string): void => {
      for (const row of rows) {
        if (row.parent !== parent || row.deleted === 1) continue;
        if (reachableFromRoot.has(row.uuid)) continue;
        reachableFromRoot.add(row.uuid);
        if (row.item_type === "CollectionType") walk(row.uuid);
      }
    };
    walk("");

    const items: LibraryItemView[] = [];
    let hidden = 0;
    for (const row of rows) {
      const op = ops.get(row.uuid);
      const isFolder = row.item_type === "CollectionType";
      const pdfCached = row.pdf_hash !== null && this.deps.blobs.has(row.pdf_hash);
      const hiddenReason =
        row.deleted === 1 ? "deleted" : row.trashed === 1 ? "trash" : isFolder && !reachableFromRoot.has(row.uuid) ? "orphan" : row.parent !== "" && !byId.has(row.parent) && row.parent !== "trash" ? "orphan" : null;
      if (hiddenReason !== null) hidden += 1;
      if (hiddenReason !== null && options.includeHidden !== true) continue;
      const content = row.content_json === null ? undefined : (JSON.parse(row.content_json) as { documentMetadata?: unknown; tags?: unknown });
      items.push({
        id: row.uuid,
        parent: row.parent,
        name: row.visible_name,
        kind: isFolder ? "folder" : row.file_type ?? "other",
        fileType: row.file_type,
        pages: row.page_count,
        sizeBytes: row.pdf_size ?? row.size_bytes,
        modifiedAt: row.modified_at,
        createdAt: row.created_at,
        tags: content?.tags ?? null,
        authors: content?.documentMetadata ?? null,
        origin: row.origin,
        hidden: hiddenReason !== null,
        hiddenReason,
        pdf: { hash: row.pdf_hash, cached: pdfCached },
        sync: op !== undefined ? evidenceFromOp(op) : cloudItemEvidence({ generation: row.root_generation, pdfCached, syncedAt: row.synced_at }),
        opId: op?.op_id ?? null,
        conversion: conversionSummary(row.conversion_json ?? op?.conversion_json ?? null),
      });
    }

    items.sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0));

    const folders: FolderView[] = rows
      .filter((row) => row.item_type === "CollectionType" && row.deleted === 0 && row.trashed === 0)
      .map((row) => ({
        id: row.uuid,
        parent: row.parent,
        name: row.visible_name,
        count: rows.filter((child) => child.parent === row.uuid && child.deleted === 0).length,
      }));

    return {
      accountId: this.deps.accountId,
      rootHash: state.current_hash,
      generation: state.current_generation,
      syncedAt: state.synced_at,
      stale: state.last_error !== null,
      lastError: state.last_error,
      schemaVersion: null,
      requestCount: state.last_request_count,
      counts: {
        items: rows.length,
        visible: items.length,
        folders: folders.length,
        documents: rows.filter((row) => row.item_type !== "CollectionType").length,
        hidden,
      },
      items,
      folders,
    };
  }

  resolveItem(reference: string): ItemRow {
    const byId = this.deps.store.getItem(this.deps.accountId, reference);
    if (byId !== undefined) return byId;
    const candidates = this.deps.store.listItems(this.deps.accountId).filter((row) => row.visible_name.toLowerCase() === reference.toLowerCase());
    if (candidates.length === 1) return candidates[0]!;
    if (candidates.length > 1) {
      throw new EngineError("INVALID_INPUT", `'${reference}' matches ${candidates.length} items; use the document id`, { details: { candidates: candidates.map((row) => row.uuid) } });
    }
    throw new EngineError("NOT_FOUND", `no item named or keyed '${reference}' in the local catalog`);
  }

  async openDocument(reference: string): Promise<{ item: ItemRow; path: string; cached: boolean; bytes: number; hash: string }> {
    const item = this.resolveItem(reference);
    if (item.pdf_hash === null) {
      throw new EngineError("NOT_FOUND", `'${item.visible_name}' has no PDF blob (kind: ${item.file_type ?? item.item_type})`);
    }
    const hash = item.pdf_hash;
    if (this.deps.blobs.has(hash)) {
      return { item, path: this.deps.blobs.path(hash), cached: true, bytes: this.deps.blobs.size(hash) ?? 0, hash };
    }
    const bytes = await this.#readBlobWithRetry(hash, `${item.uuid}.pdf`);
    if (sha256(bytes) !== hash) throw new EngineError("BLOB_HASH_MISMATCH", "downloaded PDF did not match its blob hash");
    this.deps.blobs.putVerified(bytes, "pdf", hash, this.deps.now());
    this.deps.store.setPdfCached(this.deps.accountId, item.uuid, this.deps.now());
    this.deps.store.logEvent(this.deps.accountId, "pdf.fetched", { docUuid: item.uuid, data: { bytes: bytes.byteLength } });
    return { item, path: this.deps.blobs.path(hash), cached: false, bytes: bytes.byteLength, hash };
  }
}
