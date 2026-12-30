import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HashMismatchError, sha256 } from "@remarkable/protocol";
import { EngineError } from "./errors.js";
import type { Store } from "./store.js";

/**
 * Content-addressed blob cache. A PDF is keyed by its own blob hash, so ink,
 * read position or metadata changes on the tablet never invalidate the cached
 * bytes. Writes go to a temp file and are renamed into place, so a crash leaves
 * either the previous file or the new one, never a half file.
 */
export class BlobStore {
  readonly #dir: string;
  readonly #store: Store;
  #index: Set<string>;

  constructor(dir: string, store: Store) {
    this.#dir = dir;
    this.#store = store;
    mkdirSync(join(dir), { recursive: true });
    this.#index = new Set(store.listBlobHashes());
  }

  path(hash: string): string {
    return join(this.#dir, hash.slice(0, 2), hash);
  }

  has(hash: string): boolean {
    if (this.#index.has(hash)) return true;
    try {
      statSync(this.path(hash));
      this.#index.add(hash);
      return true;
    } catch {
      return false;
    }
  }

  size(hash: string): number | undefined {
    try {
      return statSync(this.path(hash)).size;
    } catch {
      return undefined;
    }
  }

  get(hash: string): Uint8Array {
    try {
      return new Uint8Array(readFileSync(this.path(hash)));
    } catch {
      throw new EngineError("BLOB_MISSING", `blob ${hash} is not in the local cache`);
    }
  }

  /** Verify bytes against their claimed hash, then keep them if absent. */
  put(bytes: Uint8Array, kind: string, expectedHash?: string, at = Date.now()): string {
    const hash = sha256(bytes);
    if (expectedHash !== undefined && expectedHash !== hash) {
      throw new HashMismatchError(expectedHash, hash);
    }
    if (this.has(hash)) {
      this.#store.addBlob(hash, bytes.byteLength, kind, at);
      return hash;
    }
    const target = this.path(hash);
    mkdirSync(join(this.#dir, hash.slice(0, 2)), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      writeFileSync(tmp, bytes);
      renameSync(tmp, target);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.#store.addBlob(hash, bytes.byteLength, kind, at);
    this.#index.add(hash);
    return hash;
  }

  /** Adopt bytes read from the cloud after checking them against the address. */
  putVerified(bytes: Uint8Array, kind: string, expectedHash: string, at = Date.now()): string {
    return this.put(bytes, kind, expectedHash, at);
  }

  refreshIndex(): void {
    this.#index = new Set(this.#store.listBlobHashes());
  }
}
