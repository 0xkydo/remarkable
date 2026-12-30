import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type SyncStage = "plan" | "blobs" | "root" | "verify" | "done";
export type OpState =
  | "local"
  | "uploading-blobs"
  | "blobs-uploaded"
  | "committing-root"
  | "root-committed"
  | "cloud-visible"
  | "waiting-for-device"
  | "tablet-sync-observed"
  | "device-verified"
  | "error";

export interface OpRow {
  op_id: string;
  account_id: string;
  doc_uuid: string;
  title: string;
  parent: string;
  source: string;
  state: OpState;
  stage: SyncStage;
  attempts: number;
  last_error: string | null;
  last_error_code: string | null;
  retryable: number;
  pdf_hash: string;
  pdf_size: number;
  item_index_hash: string | null;
  plan_json: string;
  cloud_generation: number | null;
  cloud_root_hash: string | null;
  device_state: string | null;
  created_at: number;
  updated_at: number;
  verified_at: number | null;
  device_verified_at: number | null;
  idempotency_key: string;
  /** full resolved conversion provenance for HTML sends, JSON */
  conversion_json: string | null;
}

export interface ItemRow {
  account_id: string;
  uuid: string;
  parent: string;
  visible_name: string;
  item_type: string;
  file_type: string | null;
  page_count: number | null;
  size_bytes: number | null;
  modified_at: number | null;
  created_at: number | null;
  deleted: number;
  trashed: number;
  metadata_hash: string | null;
  content_hash: string | null;
  item_index_hash: string | null;
  pdf_hash: string | null;
  pdf_size: number | null;
  metadata_json: string | null;
  content_json: string | null;
  unknown_json: string | null;
  root_generation: number | null;
  synced_at: number | null;
  pdf_cached_at: number | null;
  origin: string;
  /** duplication of the op's conversion provenance, so the reader can show it */
  conversion_json: string | null;
}

export interface RootSnapshotRow {
  account_id: string;
  root_hash: string;
  generation: number;
  schema_version: number | null;
  payload: string;
  fetched_at: number;
  entry_count: number;
  parse_state: string;
  raw_unknown: string | null;
}

export interface RootStateRow {
  account_id: string;
  current_hash: string | null;
  current_generation: number;
  previous_hash: string | null;
  previous_generation: number | null;
  synced_at: number | null;
  last_attempt_at: number | null;
  last_error: string | null;
  last_request_count: number;
  last_changed_count: number;
}

const OP_COLUMNS: readonly (keyof OpRow)[] = [
  "op_id",
  "account_id",
  "doc_uuid",
  "title",
  "parent",
  "source",
  "state",
  "stage",
  "attempts",
  "last_error",
  "last_error_code",
  "retryable",
  "pdf_hash",
  "pdf_size",
  "item_index_hash",
  "plan_json",
  "cloud_generation",
  "cloud_root_hash",
  "device_state",
  "created_at",
  "updated_at",
  "verified_at",
  "device_verified_at",
  "idempotency_key",
  "conversion_json",
];

const ITEM_COLUMNS: readonly (keyof ItemRow)[] = [
  "account_id",
  "uuid",
  "parent",
  "visible_name",
  "item_type",
  "file_type",
  "page_count",
  "size_bytes",
  "modified_at",
  "created_at",
  "deleted",
  "trashed",
  "metadata_hash",
  "content_hash",
  "item_index_hash",
  "pdf_hash",
  "pdf_size",
  "metadata_json",
  "content_json",
  "unknown_json",
  "root_generation",
  "synced_at",
  "pdf_cached_at",
  "origin",
  "conversion_json",
];

export class Store {
  readonly db: DatabaseSync;
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec("PRAGMA synchronous=NORMAL");
    this.db.exec("PRAGMA busy_timeout=5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

      CREATE TABLE IF NOT EXISTS roots (
        account_id TEXT NOT NULL,
        root_hash TEXT NOT NULL,
        generation INTEGER NOT NULL,
        schema_version INTEGER,
        payload TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        entry_count INTEGER NOT NULL,
        parse_state TEXT NOT NULL,
        raw_unknown TEXT,
        PRIMARY KEY (account_id, root_hash)
      );

      CREATE TABLE IF NOT EXISTS root_state (
        account_id TEXT PRIMARY KEY,
        current_hash TEXT,
        current_generation INTEGER NOT NULL DEFAULT 0,
        previous_hash TEXT,
        previous_generation INTEGER,
        synced_at INTEGER,
        last_attempt_at INTEGER,
        last_error TEXT,
        last_request_count INTEGER NOT NULL DEFAULT 0,
        last_changed_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS items (
        account_id TEXT NOT NULL,
        uuid TEXT NOT NULL,
        parent TEXT NOT NULL,
        visible_name TEXT NOT NULL,
        item_type TEXT NOT NULL,
        file_type TEXT,
        page_count INTEGER,
        size_bytes INTEGER,
        modified_at INTEGER,
        created_at INTEGER,
        deleted INTEGER NOT NULL DEFAULT 0,
        trashed INTEGER NOT NULL DEFAULT 0,
        metadata_hash TEXT,
        content_hash TEXT,
        item_index_hash TEXT,
        pdf_hash TEXT,
        pdf_size INTEGER,
        metadata_json TEXT,
        content_json TEXT,
        unknown_json TEXT,
        root_generation INTEGER,
        synced_at INTEGER,
        pdf_cached_at INTEGER,
        origin TEXT NOT NULL DEFAULT 'cloud',
        PRIMARY KEY (account_id, uuid)
      );
      CREATE INDEX IF NOT EXISTS items_parent ON items (account_id, parent);

      CREATE TABLE IF NOT EXISTS blobs (
        hash TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        kind TEXT NOT NULL,
        stored_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ops (
        op_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        doc_uuid TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        parent TEXT NOT NULL,
        source TEXT NOT NULL,
        state TEXT NOT NULL,
        stage TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_error_code TEXT,
        retryable INTEGER NOT NULL DEFAULT 0,
        pdf_hash TEXT NOT NULL,
        pdf_size INTEGER NOT NULL,
        item_index_hash TEXT,
        plan_json TEXT NOT NULL,
        cloud_generation INTEGER,
        cloud_root_hash TEXT,
        device_state TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        verified_at INTEGER,
        device_verified_at INTEGER,
        idempotency_key TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ops_state ON ops (account_id, state);

      CREATE TABLE IF NOT EXISTS op_uploads (
        op_id TEXT NOT NULL,
        blob_hash TEXT NOT NULL,
        file_name TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (op_id, blob_hash)
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        op_id TEXT,
        doc_uuid TEXT,
        data_json TEXT
      );

      CREATE TABLE IF NOT EXISTS previews (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        pdf_hash TEXT NOT NULL,
        page_count INTEGER,
        title TEXT NOT NULL,
        source TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        warnings_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_events (
        seq INTEGER PRIMARY KEY,
        account_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        event TEXT NOT NULL,
        source_device_id TEXT,
        source_device_desc TEXT,
        doc_uuid TEXT,
        generation INTEGER,
        raw_json TEXT
      );
    `);
    this.addColumnIfMissing("ops", "conversion_json", "TEXT");
    this.addColumnIfMissing("items", "conversion_json", "TEXT");
  }

  private addColumnIfMissing(table: string, column: string, type: string): void {
    const columns = (this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((row) => row.name);
    if (columns.includes(column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // the transaction is already gone; keep the original error
      }
      throw error;
    }
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  getRootState(accountId: string): RootStateRow {
    const row = this.db.prepare("SELECT * FROM root_state WHERE account_id = ?").get(accountId) as RootStateRow | undefined;
    return (
      row ?? {
        account_id: accountId,
        current_hash: null,
        current_generation: 0,
        previous_hash: null,
        previous_generation: null,
        synced_at: null,
        last_attempt_at: null,
        last_error: null,
        last_request_count: 0,
        last_changed_count: 0,
      }
    );
  }

  saveRootState(row: RootStateRow): void {
    this.db
      .prepare(
        `INSERT INTO root_state (account_id, current_hash, current_generation, previous_hash, previous_generation, synced_at, last_attempt_at, last_error, last_request_count, last_changed_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           current_hash = excluded.current_hash,
           current_generation = excluded.current_generation,
           previous_hash = excluded.previous_hash,
           previous_generation = excluded.previous_generation,
           synced_at = excluded.synced_at,
           last_attempt_at = excluded.last_attempt_at,
           last_error = excluded.last_error,
           last_request_count = excluded.last_request_count,
           last_changed_count = excluded.last_changed_count`,
      )
      .run(
        row.account_id,
        row.current_hash,
        row.current_generation,
        row.previous_hash,
        row.previous_generation,
        row.synced_at,
        row.last_attempt_at,
        row.last_error,
        row.last_request_count,
        row.last_changed_count,
      );
  }

  saveRootSnapshot(row: RootSnapshotRow): void {
    this.db
      .prepare(
        `INSERT INTO roots (account_id, root_hash, generation, schema_version, payload, fetched_at, entry_count, parse_state, raw_unknown)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id, root_hash) DO UPDATE SET
           generation = excluded.generation,
           fetched_at = excluded.fetched_at,
           entry_count = excluded.entry_count,
           parse_state = excluded.parse_state,
           raw_unknown = excluded.raw_unknown`,
      )
      .run(row.account_id, row.root_hash, row.generation, row.schema_version, row.payload, row.fetched_at, row.entry_count, row.parse_state, row.raw_unknown);
  }

  getRootSnapshot(accountId: string, rootHash: string): RootSnapshotRow | undefined {
    return this.db.prepare("SELECT * FROM roots WHERE account_id = ? AND root_hash = ?").get(accountId, rootHash) as RootSnapshotRow | undefined;
  }

  listRootSnapshots(accountId: string, limit: number): RootSnapshotRow[] {
    return this.db.prepare("SELECT * FROM roots WHERE account_id = ? ORDER BY fetched_at DESC LIMIT ?").all(accountId, limit) as unknown as RootSnapshotRow[];
  }

  listItems(accountId: string): ItemRow[] {
    return this.db.prepare("SELECT * FROM items WHERE account_id = ?").all(accountId) as unknown as ItemRow[];
  }

  getItem(accountId: string, uuid: string): ItemRow | undefined {
    return this.db.prepare("SELECT * FROM items WHERE account_id = ? AND uuid = ?").get(accountId, uuid) as ItemRow | undefined;
  }

  findItemByName(accountId: string, name: string): ItemRow | undefined {
    return this.db
      .prepare("SELECT * FROM items WHERE account_id = ? AND visible_name = ? COLLATE NOCASE AND item_type = 'folder' ORDER BY synced_at DESC LIMIT 1")
      .get(accountId, name) as ItemRow | undefined;
  }

  upsertItem(row: ItemRow): void {
    const placeholders = ITEM_COLUMNS.map(() => "?").join(", ");
    const updates = ITEM_COLUMNS.filter((column) => column !== "account_id" && column !== "uuid")
      .map((column) => `${column} = excluded.${column}`)
      .join(", ");
    this.db
      .prepare(`INSERT INTO items (${ITEM_COLUMNS.join(", ")}) VALUES (${placeholders}) ON CONFLICT(account_id, uuid) DO UPDATE SET ${updates}`)
      .run(...ITEM_COLUMNS.map((column) => row[column] as string | number | null));
  }

  deleteItem(accountId: string, uuid: string): void {
    this.db.prepare("DELETE FROM items WHERE account_id = ? AND uuid = ? AND origin = 'cloud'").run(accountId, uuid);
  }

  setPdfCached(accountId: string, uuid: string, at: number): void {
    this.db.prepare("UPDATE items SET pdf_cached_at = ? WHERE account_id = ? AND uuid = ?").run(at, accountId, uuid);
  }

  addBlob(hash: string, size: number, kind: string, at: number): void {
    this.db.prepare("INSERT INTO blobs (hash, size, kind, stored_at) VALUES (?, ?, ?, ?) ON CONFLICT(hash) DO UPDATE SET size = excluded.size").run(hash, size, kind, at);
  }

  hasBlob(hash: string): boolean {
    const row = this.db.prepare("SELECT 1 AS present FROM blobs WHERE hash = ?").get(hash) as { present: number } | undefined;
    return row !== undefined;
  }

  listBlobHashes(): string[] {
    return (this.db.prepare("SELECT hash FROM blobs").all() as { hash: string }[]).map((row) => row.hash);
  }

  deleteBlob(hash: string): void {
    this.db.prepare("DELETE FROM blobs WHERE hash = ?").run(hash);
  }

  insertOp(row: OpRow): void {
    const placeholders = OP_COLUMNS.map(() => "?").join(", ");
    this.db
      .prepare(`INSERT INTO ops (${OP_COLUMNS.join(", ")}) VALUES (${placeholders})`)
      .run(...OP_COLUMNS.map((column) => row[column] as string | number | null));
  }

  getOp(opId: string): OpRow | undefined {
    return this.db.prepare("SELECT * FROM ops WHERE op_id = ?").get(opId) as OpRow | undefined;
  }

  getOpByDocUuid(accountId: string, docUuid: string): OpRow | undefined {
    return this.db.prepare("SELECT * FROM ops WHERE account_id = ? AND doc_uuid = ?").get(accountId, docUuid) as OpRow | undefined;
  }

  getOpByIdempotencyKey(accountId: string, key: string): OpRow | undefined {
    return this.db.prepare("SELECT * FROM ops WHERE account_id = ? AND idempotency_key = ?").get(accountId, key) as OpRow | undefined;
  }

  listOps(accountId: string, limit = 100): OpRow[] {
    return this.db.prepare("SELECT * FROM ops WHERE account_id = ? ORDER BY created_at DESC LIMIT ?").all(accountId, limit) as unknown as OpRow[];
  }

  listActiveOps(accountId: string): OpRow[] {
    return this.db
      .prepare(
        "SELECT * FROM ops WHERE account_id = ? AND state NOT IN ('device-verified') AND (retryable = 1 OR state != 'error') ORDER BY created_at ASC",
      )
      .all(accountId) as unknown as OpRow[];
  }

  updateOp(opId: string, fields: Partial<Pick<OpRow, (typeof OP_COLUMNS)[number]>>): void {
    const entries = Object.entries(fields).filter(([key]) => (OP_COLUMNS as readonly string[]).includes(key));
    if (entries.length === 0) return;
    const assignments = entries.map(([key]) => `${key} = ?`).join(", ");
    this.db
      .prepare(`UPDATE ops SET ${assignments} WHERE op_id = ?`)
      .run(...entries.map(([, value]) => value as string | number | null), opId);
  }

  recordUpload(opId: string, blobHash: string, fileName: string, at: number): void {
    this.db.prepare("INSERT INTO op_uploads (op_id, blob_hash, file_name, at) VALUES (?, ?, ?, ?) ON CONFLICT(op_id, blob_hash) DO NOTHING").run(opId, blobHash, fileName, at);
  }

  listUploads(opId: string): { blob_hash: string; file_name: string }[] {
    return this.db.prepare("SELECT blob_hash, file_name FROM op_uploads WHERE op_id = ?").all(opId) as { blob_hash: string; file_name: string }[];
  }

  logEvent(accountId: string, kind: string, data: { opId?: string; docUuid?: string; data?: unknown; at?: number } = {}): void {
    this.db
      .prepare("INSERT INTO events (account_id, at, kind, op_id, doc_uuid, data_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(accountId, data.at ?? Date.now(), kind, data.opId ?? null, data.docUuid ?? null, data.data === undefined ? null : JSON.stringify(data.data));
  }

  listEvents(accountId: string, limit = 50): { id: number; at: number; kind: string; op_id: string | null; doc_uuid: string | null; data_json: string | null }[] {
    return this.db.prepare("SELECT * FROM events WHERE account_id = ? ORDER BY id DESC LIMIT ?").all(accountId, limit) as never;
  }

  addDeviceEvent(row: { seq: number; accountId: string; at: number; event: string; sourceDeviceId: string | null; sourceDeviceDesc: string | null; docUuid: string | null; generation: number | null; raw: string }): boolean {
    const result = this.db
      .prepare(
        "INSERT INTO device_events (seq, account_id, at, event, source_device_id, source_device_desc, doc_uuid, generation, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(seq) DO NOTHING",
      )
      .run(row.seq, row.accountId, row.at, row.event, row.sourceDeviceId, row.sourceDeviceDesc, row.docUuid, row.generation, row.raw);
    return Number(result.changes) > 0;
  }

  lastDeviceSeq(accountId: string): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM device_events WHERE account_id = ?").get(accountId) as { seq: number };
    return row.seq;
  }

  listDeviceEvents(accountId: string, limit = 20): { seq: number; at: number; event: string; source_device_id: string | null; source_device_desc: string | null; doc_uuid: string | null; generation: number | null }[] {
    return this.db
      .prepare("SELECT seq, at, event, source_device_id, source_device_desc, doc_uuid, generation FROM device_events WHERE account_id = ? ORDER BY seq DESC LIMIT ?")
      .all(accountId, limit) as never;
  }

  savePreview(row: { id: string; accountId: string; createdAt: number; pdfHash: string; pageCount: number | null; title: string; source: string; provenanceJson: string; warningsJson: string }): void {
    this.db
      .prepare("INSERT INTO previews (id, account_id, created_at, pdf_hash, page_count, title, source, provenance_json, warnings_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.accountId, row.createdAt, row.pdfHash, row.pageCount, row.title, row.source, row.provenanceJson, row.warningsJson);
  }

  getPreview(id: string, accountId: string): { id: string; account_id: string; created_at: number; pdf_hash: string; page_count: number | null; title: string; source: string; provenance_json: string; warnings_json: string } | undefined {
    return this.db.prepare("SELECT * FROM previews WHERE id = ? AND account_id = ?").get(id, accountId) as never;
  }

  listPreviews(accountId: string, limit = 10): { id: string; created_at: number; title: string; page_count: number | null; pdf_hash: string }[] {
    return this.db.prepare("SELECT id, created_at, title, page_count, pdf_hash FROM previews WHERE account_id = ? ORDER BY created_at DESC LIMIT ?").all(accountId, limit) as never;
  }

  deletePreview(id: string): void {
    this.db.prepare("DELETE FROM previews WHERE id = ?").run(id);
  }

  close(): void {
    this.db.close();
  }
}
