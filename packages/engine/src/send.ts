import { readFileSync } from "node:fs";
import { basename } from "node:path";
import {
  RootConflictError,
  buildPdfDocumentBlobs,
  countPdfPages,
  findEntry,
  newDocumentId,
  parseIndex,
  serializeItemIndex,
  sha256,
  upsertEntry,
  type IndexEntry,
  type RootPointer,
} from "@remarkable/protocol";
import { EngineError, asEngineError } from "./errors.js";
import type { BlobStore } from "./blobs.js";
import type { ItemRow, OpRow, Store } from "./store.js";
import type { CloudTransport } from "./transport/types.js";
import type { ConversionProvenance, ConversionResult, ConverterInput, ConverterOptions, HtmlConverter } from "./converter/types.js";
import { LostResponseError } from "./transport/fixture.js";
import { newDocumentId as newId } from "@remarkable/protocol";
import { isSchemaSupported } from "@remarkable/protocol";

export interface SendInput {
  filePath?: string;
  bytes?: Uint8Array;
  /** HTML entry points go through the converter and join the same pipeline */
  html?: { kind: "file" | "url" | "html"; value: string };
  title?: string;
  /** folder name, folder id, "" or "Library" for the root */
  folder?: string;
  source: "cli" | "ui" | "test";
  idempotencyKey?: string;
  /** HTML conversion knobs (page box, margins, reader mode, timeouts) */
  conversion?: ConverterOptions;
  /** send a PDF that was converted and inspected earlier, without converting again */
  previewId?: string;
}

export interface PlanChild {
  hash: string;
  fileName: string;
  kind: string;
  size: number;
}

export interface SendPlan {
  docUuid: string;
  parent: string;
  title: string;
  pdfHash: string;
  pdfSize: number;
  pageCount: number;
  createdTime: number;
  children: PlanChild[];
  itemIndexHash: string;
  converter: string | null;
  sourceRef: string | null;
  conversion: ConversionProvenance | null;
}

export interface SendDeps {
  store: Store;
  blobs: BlobStore;
  transport: CloudTransport;
  accountId: string;
  commitAttempts: number;
  now: () => number;
  converter: HtmlConverter;
}

/**
 * The upload state machine.
 *
 * Stages are persisted before each network action, the document id is minted and
 * stored before the first byte leaves the machine, and every child blob is
 * content addressed, so replaying any prefix of this machine is safe: no second
 * document, no second identity, no re-upload of bytes the cloud already has.
 */
export class SendService {
  constructor(private readonly deps: SendDeps) {}

  async enqueue(input: SendInput): Promise<{ op: OpRow; reused: boolean; converted: boolean }> {
    const now = this.deps.now();
    const idempotencyKey = input.idempotencyKey ?? newDocumentId();
    const existing = this.deps.store.getOpByIdempotencyKey(this.deps.accountId, idempotencyKey);
    if (existing !== undefined) return { op: existing, reused: true, converted: existing.item_index_hash !== null && existing.plan_json.includes('"converter":null') === false };

    const folder = this.#resolveFolder(input.folder);
    const resolved =
      input.previewId === undefined
        ? await this.#resolvePdf(input)
        : this.#resolvePreview(input.previewId);
    const pdfHash = resolved.pdfHash ?? this.deps.blobs.put(resolved.pdf!, "pdf", undefined, now);
    const planSource = resolved.provenance?.source ?? (input.html === undefined ? (input.filePath ?? "bytes") : `${input.html.kind}:${input.html.value}`);
    const title = (input.title ?? resolved.title ?? "Untitled").trim() || "Untitled";
    const provenance = resolved.provenance ?? null;
    const docUuid = newDocumentId();
    const pageCount = Math.max(1, resolved.pageCount ?? countPdfPages(resolved.pdf!));
    const pageIds = Array.from({ length: pageCount }, () => newDocumentId());
    const blobs = buildPdfDocumentBlobs({
      visibleName: title,
      parent: folder.uuid,
      pageCount,
      sizeInBytes: resolved.size ?? resolved.pdf!.byteLength,
      createdTime: now,
      documentId: docUuid,
      pages: pageIds,
      ...(resolved.documentMetadata === undefined ? {} : { documentMetadata: resolved.documentMetadata }),
    });
    const metaHash = this.deps.blobs.put(blobs.metadata, "metadata", undefined, now);
    const contentHash = this.deps.blobs.put(blobs.content, "content", undefined, now);
    const pagedataHash = this.deps.blobs.put(blobs.pagedata, "pagedata", undefined, now);
    const children: PlanChild[] = [
      { hash: contentHash, fileName: `${docUuid}.content`, kind: "content", size: blobs.content.byteLength },
      { hash: metaHash, fileName: `${docUuid}.metadata`, kind: "metadata", size: blobs.metadata.byteLength },
      { hash: pagedataHash, fileName: `${docUuid}.pagedata`, kind: "pagedata", size: blobs.pagedata.byteLength },
      { hash: pdfHash, fileName: `${docUuid}.pdf`, kind: "pdf", size: resolved.size ?? resolved.pdf!.byteLength },
    ];
    const itemIndex = serializeItemIndex(
      docUuid,
      children.map((child) => ({ hash: child.hash, type: 0 as const, id: child.fileName, subfiles: 0, size: child.size })),
    );
    const plan: SendPlan = {
      docUuid,
      parent: folder.uuid,
      title,
      pdfHash,
      pdfSize: resolved.size ?? resolved.pdf!.byteLength,
      pageCount,
      createdTime: now,
      children,
      itemIndexHash: itemIndex.hash,
      converter: resolved.converter,
      sourceRef: planSource,
      conversion: provenance,
    };

    const itemRow: ItemRow = {
      account_id: this.deps.accountId,
      uuid: docUuid,
      parent: folder.uuid,
      visible_name: title,
      item_type: "DocumentType",
      file_type: "pdf",
      page_count: pageCount,
      size_bytes: resolved.size ?? resolved.pdf!.byteLength,
      modified_at: now,
      created_at: now,
      deleted: 0,
      trashed: 0,
      metadata_hash: metaHash,
      content_hash: contentHash,
      item_index_hash: itemIndex.hash,
      pdf_hash: pdfHash,
      pdf_size: resolved.size ?? resolved.pdf!.byteLength,
      metadata_json: Buffer.from(blobs.metadata).toString("utf8"),
      content_json: Buffer.from(blobs.content).toString("utf8"),
      unknown_json: JSON.stringify({ createdByThisClient: true }),
      root_generation: null,
      synced_at: null,
      pdf_cached_at: now,
      origin: "local",
      conversion_json: provenance === null ? null : JSON.stringify(provenance),
    };

    const op: OpRow = {
      op_id: `op_${newDocumentId()}`,
      account_id: this.deps.accountId,
      doc_uuid: docUuid,
      title,
      parent: folder.uuid,
      source: input.source,
      state: "local",
      stage: "plan",
      attempts: 0,
      last_error: null,
      last_error_code: null,
      retryable: 0,
      pdf_hash: pdfHash,
      pdf_size: resolved.size ?? resolved.pdf!.byteLength,
      item_index_hash: itemIndex.hash,
      plan_json: JSON.stringify(plan),
      cloud_generation: null,
      cloud_root_hash: null,
      device_state: null,
      created_at: now,
      updated_at: now,
      verified_at: null,
      device_verified_at: null,
      idempotency_key: idempotencyKey,
      conversion_json: provenance === null ? null : JSON.stringify(provenance),
    };

    this.deps.store.transaction(() => {
      this.deps.store.upsertItem(itemRow);
      this.deps.store.insertOp(op);
      this.deps.store.logEvent(this.deps.accountId, "op.created", {
        opId: op.op_id,
        docUuid,
        data: {
          title,
          folder: folder.name,
          bytes: resolved.size ?? resolved.pdf!.byteLength,
          converter: resolved.converter,
          warnings: provenance?.warnings.map((warning) => warning.code) ?? [],
        },
      });
    });

    return { op, reused: false, converted: resolved.converter !== null };
  }

  get(opId: string): OpRow {
    const op = this.deps.store.getOp(opId);
    if (op === undefined) throw new EngineError("NOT_FOUND", `operation ${opId} was not found`);
    return op;
  }

  /** Push the operation as far as it can go without waiting for a device. */
  async advance(opId: string): Promise<OpRow> {
    let op = this.get(opId);
    for (let step = 0; step < 8; step++) {
      const plan = JSON.parse(op.plan_json) as SendPlan;
      switch (op.stage) {
        case "plan": {
          op = this.#patch(op, { stage: "blobs", state: "uploading-blobs", attempts: 0, last_error: null, last_error_code: null, retryable: 0 });
          break;
        }
        case "blobs": {
          try {
            await this.#uploadBlobs(op, plan);
          } catch (error) {
            const result = this.#handleFailure(op, error);
            if (result.stage === "blobs" && result.state === "error") return result;
            op = result;
            break;
          }
          op = this.#patch(op, { stage: "root", state: "blobs-uploaded", attempts: 0, last_error: null, last_error_code: null, retryable: 0 });
          break;
        }
        case "root": {
          op = await this.#commitRoot(op, plan);
          if (op.state === "error") return op;
          break;
        }
        case "verify": {
          op = await this.#verifyCommitted(op, plan);
          if (op.state === "error" && op.retryable === 0) return op;
          break;
        }
        case "done": {
          return op;
        }
      }
    }
    return this.get(opId);
  }

  /** Mark the operation as explicitly waiting on a tablet, when someone asks. */
  waitForDevice(opId: string): OpRow {
    const op = this.get(opId);
    if (op.state === "cloud-visible") return this.#patch(op, { state: "waiting-for-device" });
    return op;
  }

  retry(opId: string): OpRow {
    const op = this.get(opId);
    if (op.state !== "error") return op;
    const stage = op.stage === "root" || op.stage === "verify" ? op.stage : "blobs";
    return this.#patch(op, { state: stage === "blobs" ? "uploading-blobs" : stage === "root" ? "committing-root" : "root-committed", retryable: 0, last_error: null, last_error_code: null });
  }

  async #uploadBlobs(op: OpRow, plan: SendPlan): Promise<void> {
    const uploaded = new Set(this.deps.store.listUploads(op.op_id).map((row) => row.blob_hash));
    for (const child of plan.children) {
      if (uploaded.has(child.hash)) continue;
      const bytes = this.deps.blobs.get(child.hash);
      await this.deps.transport.writeBlob(child.hash, child.fileName, bytes);
      this.deps.store.recordUpload(op.op_id, child.hash, child.fileName, this.deps.now());
      this.deps.store.logEvent(this.deps.accountId, "op.blob-uploaded", { opId: op.op_id, docUuid: op.doc_uuid, data: { fileName: child.fileName, hash: child.hash } });
    }
    if (!uploaded.has(plan.itemIndexHash)) {
      const itemIndex = serializeItemIndex(
        plan.docUuid,
        plan.children.map((child) => ({ hash: child.hash, type: 0 as const, id: child.fileName, subfiles: 0, size: child.size })),
      );
      await this.deps.transport.writeBlob(itemIndex.hash, `${plan.docUuid}.docSchema`, itemIndex.bytes);
      this.deps.store.recordUpload(op.op_id, itemIndex.hash, `${plan.docUuid}.docSchema`, this.deps.now());
      this.deps.store.logEvent(this.deps.accountId, "op.index-uploaded", { opId: op.op_id, docUuid: op.doc_uuid, data: { itemIndexHash: itemIndex.hash } });
    }
  }

  async #commitRoot(op: OpRow, plan: SendPlan): Promise<OpRow> {
    op = this.#patch(op, { state: "committing-root" });
    const maxAttempts = this.deps.commitAttempts;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let pointer: RootPointer;
      try {
        pointer = await this.deps.transport.readRoot();
      } catch (error) {
        lastError = error;
        const result = this.#handleFailure(op, error, attempt, maxAttempts);
        if (result.state !== "error") {
          op = result;
          continue;
        }
        return result;
      }

      if (!isSchemaSupported(pointer)) {
        return this.#fatal(op, new EngineError("UNSUPPORTED_SCHEMA", `the root reports index schema ${pointer.schemaVersion}; refusing to write a root this client cannot read`), "root");
      }

      let entries: IndexEntry[] = [];
      try {
        if (pointer.hash !== "") {
          const bytes = await this.deps.transport.readBlob(pointer.hash, "root.docSchema");
          entries = parseIndex(Buffer.from(bytes).toString("utf8")).entries;
        }
      } catch (error) {
        lastError = error;
        const result = this.#handleFailure(op, error, attempt, maxAttempts);
        if (result.state !== "error") {
          op = result;
          continue;
        }
        return result;
      }

      const existing = findEntry(entries, plan.docUuid);
      if (existing !== undefined && existing.hash === plan.itemIndexHash) {
        this.deps.store.logEvent(this.deps.accountId, "op.root-already-references-doc", { opId: op.op_id, docUuid: op.doc_uuid, data: { generation: pointer.generation } });
        return this.#patch(op, { stage: "verify", state: "root-committed", cloud_generation: pointer.generation, cloud_root_hash: pointer.hash, attempts: attempt, retryable: 0, last_error: null, last_error_code: null });
      }

      const nextEntries = upsertEntry(entries, { hash: plan.itemIndexHash, type: 0, id: plan.docUuid, subfiles: plan.children.length, size: plan.pdfSize });
      const root = serializeRootIndexSafe(nextEntries);
      try {
        await this.deps.transport.writeBlob(root.hash, "root.docSchema", root.bytes);
      } catch (error) {
        lastError = error;
        const result = this.#handleFailure(op, error, attempt, maxAttempts);
        if (result.state !== "error") {
          op = result;
          continue;
        }
        return result;
      }

      try {
        const committed = await this.deps.transport.commitRoot({ hash: root.hash, generation: pointer.generation, broadcast: true });
        this.deps.store.logEvent(this.deps.accountId, "op.root-committed", { opId: op.op_id, docUuid: op.doc_uuid, data: { generation: committed.generation, rootHash: committed.hash } });
        return this.#patch(op, {
          stage: "verify",
          state: "root-committed",
          cloud_generation: committed.generation,
          cloud_root_hash: committed.hash,
          attempts: attempt,
          last_error: null,
          last_error_code: null,
          retryable: 0,
        });
      } catch (error) {
        if (error instanceof RootConflictError) {
          this.deps.store.logEvent(this.deps.accountId, "op.root-conflict", { opId: op.op_id, docUuid: op.doc_uuid, data: { attempt, generation: pointer.generation } });
          lastError = error;
          continue;
        }
        lastError = error;
        const landed = await this.#readBack(plan);
        if (landed !== undefined) {
          this.deps.store.logEvent(this.deps.accountId, "op.root-committed-after-lost-response", { opId: op.op_id, docUuid: op.doc_uuid, data: { generation: landed.generation } });
          return this.#patch(op, { stage: "verify", state: "root-committed", cloud_generation: landed.generation, cloud_root_hash: landed.hash, attempts: attempt, retryable: 0, last_error: null, last_error_code: null });
        }
        const result = this.#handleFailure(op, error, attempt, maxAttempts);
        if (result.state !== "error") {
          op = result;
          continue;
        }
        return result;
      }
    }
    const exhausted = new EngineError("ROOT_COMMIT_EXHAUSTED", `root commit still conflicting after ${maxAttempts} attempts`, {
      retryable: true,
      ...(lastError === undefined ? {} : { cause: lastError }),
    });
    return this.#handleFailure(op, exhausted, maxAttempts - 1, maxAttempts);
  }

  /** Did a commit we thought failed actually take effect? */
  async #readBack(plan: SendPlan): Promise<RootPointer | undefined> {
    try {
      const pointer = await this.deps.transport.readRoot();
      if (pointer.hash === "") return undefined;
      const bytes = await this.deps.transport.readBlob(pointer.hash, "root.docSchema");
      const entries = parseIndex(Buffer.from(bytes).toString("utf8")).entries;
      const entry = findEntry(entries, plan.docUuid);
      if (entry !== undefined && entry.hash === plan.itemIndexHash) return pointer;
      return undefined;
    } catch {
      return undefined;
    }
  }

  async #verifyCommitted(op: OpRow, plan: SendPlan): Promise<OpRow> {
    const now = this.deps.now();
    let pointer: RootPointer;
    try {
      pointer = await this.deps.transport.readRoot();
    } catch (error) {
      return this.#handleFailure(op, error, 0, Math.max(1, this.deps.commitAttempts));
    }
    if (pointer.hash === "") {
      return this.#fatal(op, new EngineError("ROOT_READBACK_MISSING", "the account root is empty after committing a root", { retryable: true }), "root");
    }
    let entry: IndexEntry | undefined;
    try {
      const bytes = await this.deps.transport.readBlob(pointer.hash, "root.docSchema");
      entry = findEntry(parseIndex(Buffer.from(bytes).toString("utf8")).entries, plan.docUuid);
    } catch (error) {
      return this.#handleFailure(op, error, 0, Math.max(1, this.deps.commitAttempts));
    }
    if (entry === undefined || entry.hash !== plan.itemIndexHash) {
      this.deps.store.logEvent(this.deps.accountId, "op.verify-missing", { opId: op.op_id, docUuid: op.doc_uuid, data: { generation: pointer.generation } });
      return this.#fatal(op, new EngineError("ROOT_READBACK_MISSING", "the fresh root does not reference this document", { retryable: true }), "root");
    }

    const missing = this.deps.transport.missingBlobs === undefined ? [] : await this.deps.transport.missingBlobs([plan.pdfHash]);
    if (missing.includes(plan.pdfHash)) {
      return this.#fatal(op, new EngineError("BLOB_MISSING", "the cloud accepted the root but reports the PDF blob missing", { retryable: true }), "verify");
    }

    const verified = this.#patch(op, {
      state: "cloud-visible",
      stage: "done",
      cloud_generation: pointer.generation,
      cloud_root_hash: pointer.hash,
      verified_at: now,
      retryable: 0,
      last_error: null,
      last_error_code: null,
    });
    this.#syncItemFromOp(verified, plan);
    this.deps.store.logEvent(this.deps.accountId, "op.cloud-visible", { opId: op.op_id, docUuid: op.doc_uuid, data: { generation: pointer.generation, requests: "root read + pdf presence" } });
    return verified;
  }

  #syncItemFromOp(op: OpRow, plan: SendPlan): void {
    const item = this.deps.store.getItem(this.deps.accountId, op.doc_uuid);
    if (item === undefined) return;
    this.deps.store.upsertItem({
      ...item,
      item_index_hash: plan.itemIndexHash,
      root_generation: op.cloud_generation,
      synced_at: this.deps.now(),
      pdf_cached_at: item.pdf_cached_at ?? this.deps.now(),
    });
  }

  #patch(op: OpRow, fields: Partial<OpRow>): OpRow {
    this.deps.store.updateOp(op.op_id, { ...fields, updated_at: this.deps.now() });
    return this.get(op.op_id);
  }

  #handleFailure(op: OpRow, error: unknown, attempt = 0, maxAttempts = 1): OpRow {
    const engineError = error instanceof RootConflictError ? new EngineError("TRANSPORT_ERROR", error.message, { retryable: true, cause: error }) : asEngineError(error);
    const exhausted = attempt + 1 >= maxAttempts;
    if (exhausted && engineError.retryable) {
      const parked = new EngineError("ROOT_COMMIT_EXHAUSTED", `${engineError.code}: ${engineError.message} (parked after ${maxAttempts} attempt${maxAttempts === 1 ? "" : "s"})`, {
        retryable: true,
        cause: engineError,
      });
      return this.#fatal(op, parked, op.stage);
    }
    if (!engineError.retryable) {
      return this.#fatal(op, engineError, op.stage === "plan" ? "blobs" : op.stage);
    }
    const next = this.#patch(op, {
      attempts: op.attempts + 1,
      last_error: engineError.message,
      last_error_code: engineError.code,
      retryable: 1,
      state: error instanceof LostResponseError ? "committing-root" : op.state,
    });
    return next;
  }

  #fatal(op: OpRow, error: EngineError, stage: OpRow["stage"] = op.stage): OpRow {
    const failed = this.#patch(op, {
      state: "error",
      stage,
      attempts: op.attempts + 1,
      last_error: error.message,
      last_error_code: error.code,
      retryable: error.retryable ? 1 : 0,
    });
    this.deps.store.logEvent(this.deps.accountId, "op.error", { opId: op.op_id, docUuid: op.doc_uuid, data: { code: error.code, message: error.message, retryable: error.retryable } });
    return failed;
  }

  #resolveFolder(folder: string | undefined): { uuid: string; name: string } {
    if (folder === undefined || folder === "" || folder === "/" || folder === "Library" || folder === "library") {
      return { uuid: "", name: "Library" };
    }
    const rows = this.deps.store.listItems(this.deps.accountId);
    const byId = rows.find((row) => row.uuid === folder);
    if (byId !== undefined && byId.item_type === "CollectionType") return { uuid: byId.uuid, name: byId.visible_name };
    const byName = rows.filter((row) => row.item_type === "CollectionType" && row.visible_name.toLowerCase() === folder.toLowerCase());
    if (byName.length === 1) return { uuid: byName[0]!.uuid, name: byName[0]!.visible_name };
    if (byName.length > 1) {
      throw new EngineError("INVALID_INPUT", `folder name '${folder}' is ambiguous`, { details: { candidates: byName.map((row) => ({ id: row.uuid, path: row.visible_name })) } });
    }
    const known = rows.filter((row) => row.item_type === "CollectionType").map((row) => row.visible_name);
    throw new EngineError("FOLDER_NOT_FOUND", `no folder named '${folder}'`, { details: { folders: known } });
  }

  async #resolvePdf(input: SendInput): Promise<ResolvedPdf> {
    if (input.bytes !== undefined) {
      return { pdf: input.bytes, ...(input.title === undefined ? {} : { title: input.title }), converter: null };
    }
    if (input.filePath !== undefined) {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(readFileSync(input.filePath));
      } catch (error) {
        throw new EngineError("INVALID_INPUT", `cannot read ${input.filePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      const name = basename(input.filePath);
      if (Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "%PDF") {
        return { pdf: bytes, ...(input.title === undefined ? { title: name.replace(/\.pdf$/i, "") } : { title: input.title }), converter: null };
      }
      if (/\.html?$/i.test(name)) {
        const conversion = await this.deps.converter.convert({ kind: "file", path: input.filePath }, input.conversion);
        return this.#fromConversion(conversion, input, name.replace(/\.html?$/i, ""));
      }
      throw new EngineError("INVALID_INPUT", `${name} is neither a PDF nor an HTML file`);
    }
    if (input.html !== undefined) {
      const source: ConverterInput =
        input.html.kind === "url"
          ? { kind: "url", url: input.html.value }
          : input.html.kind === "file"
            ? { kind: "file", path: input.html.value }
            : { kind: "html", html: input.html.value };
      const conversion = await this.deps.converter.convert(source, input.conversion);
      return this.#fromConversion(conversion, input);
    }
    throw new EngineError("INVALID_INPUT", "send needs a file path, bytes, an HTML source, or a preview id");
  }

  /**
   * Conversion output joins the ordinary PDF path here. The only additions are
   * provenance (for the reader and the CLI) and a compact summary inside the
   * document metadata that the tablet will also receive.
   */
  #fromConversion(conversion: ConversionResult, input: SendInput, fallbackTitle?: string): ResolvedPdf {
    const provenance = conversion.provenance;
    const warnings = provenance.warnings.map((warning) => warning.code);
    return {
      pdf: conversion.pdf,
      title: input.title ?? (conversion.meta.title ?? fallbackTitle),
      converter: conversion.meta.converter,
      provenance,
      pageCount: provenance.pageCount ?? undefined,
      documentMetadata: {
        source: provenance.source,
        converter: provenance.converter,
        page: provenance.settings.page.preset,
        convertedAt: new Date(provenance.finishedAt).toISOString(),
        ...(warnings.length === 0 ? {} : { conversionWarnings: warnings }),
      },
    };
  }

  /** A preview was converted and inspected by the UI; reuse its exact bytes. */
  #resolvePreview(previewId: string): ResolvedPdf {
    const preview = this.deps.store.getPreview(previewId, this.deps.accountId);
    if (preview === undefined) throw new EngineError("NOT_FOUND", `conversion preview ${previewId} is not available (it may have expired)`);
    const provenance = JSON.parse(preview.provenance_json) as ConversionProvenance;
    return {
      pdf: this.deps.blobs.get(preview.pdf_hash),
      pdfHash: preview.pdf_hash,
      title: preview.title,
      converter: provenance.converter,
      provenance,
      ...(preview.page_count === null ? {} : { pageCount: preview.page_count }),
      documentMetadata: { source: provenance.source, converter: provenance.converter, page: provenance.settings.page.preset },
    };
  }

  /**
   * Convert without sending, keep the PDF locally for inspection, and return
   * the diagnostics so a human can decide before the document is uploaded.
   */
  async convertForPreview(input: SendInput & { title?: string }): Promise<PreviewView> {
    const resolved = await this.#resolvePdf(input);
    if (resolved.provenance === undefined) {
      throw new EngineError("INVALID_INPUT", "preview needs an HTML source, not a PDF");
    }
    const provenance = resolved.provenance ?? null;
    const pdfHash = this.deps.blobs.put(resolved.pdf!, "converted", undefined, this.deps.now());
    const id = `prev_${newId()}`;
    const title = (input.title ?? resolved.title ?? provenance.title ?? "Untitled").trim() || "Untitled";
    this.deps.store.savePreview({
      id,
      accountId: this.deps.accountId,
      createdAt: this.deps.now(),
      pdfHash,
      pageCount: provenance.pageCount,
      title,
      source: provenance.source,
      provenanceJson: JSON.stringify(provenance),
      warningsJson: JSON.stringify(provenance.warnings),
    });
    this.deps.store.logEvent(this.deps.accountId, "convert.preview", {
      data: { previewId: id, source: provenance.source, warnings: provenance.warnings.map((warning) => warning.code) },
    });
    return {
      previewId: id,
      pdfHash,
      pageCount: provenance.pageCount,
      bytes: resolved.pdf!.byteLength,
      title,
      provenance,
      warnings: provenance.warnings,
    };
  }
}

export interface PreviewView {
  previewId: string;
  pdfHash: string;
  pageCount: number | null;
  bytes: number;
  title: string;
  provenance: ConversionProvenance;
  warnings: ConversionProvenance["warnings"];
}

interface ResolvedPdf {
  pdf?: Uint8Array;
  pdfHash?: string;
  size?: number;
  pageCount?: number;
  title?: string;
  converter: string | null;
  provenance?: ConversionProvenance;
  documentMetadata?: Record<string, unknown>;
}

const serializeRootIndexSafe = (entries: readonly IndexEntry[]): { bytes: Uint8Array; hash: string } => {
  const sorted = [...entries];
  const totalSize = sorted.reduce((acc, entry) => acc + entry.size, 0);
  const records = ["4\n", `0:.:${sorted.length}:${totalSize}\n`];
  for (const entry of sorted.sort((a, b) => a.id.localeCompare(b.id))) {
    records.push(`${entry.hash}:0:${entry.id}:${entry.subfiles}:${entry.size}\n`);
  }
  const bytes = new TextEncoder().encode(records.join(""));
  return { bytes, hash: sha256(bytes) };
};
