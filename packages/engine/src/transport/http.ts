import {
  BlobNotFoundError,
  ProtocolError,
  RootConflictError,
  crc32cBase64,
  parseRootPointer,
  sha256,
  type CommitRootRequest,
  type RootPointer,
} from "@remarkable/protocol";
import { emptyStats, type CloudTransport, type TransportStats } from "./types.js";
import type { TokenProvider } from "./auth.js";

export interface HttpTransportOptions {
  syncHost: string;
  tokens: TokenProvider;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Live HTTP adapter: sync-v4 root reads with a v3 fallback, sync-v3 blob
 * read/write with rm-filename and x-goog-hash, and a generation-checked root
 * PUT. It surfaces 401/403, 409/412 and 404 as distinct typed errors so the same
 * sync engine above it can renew a token, rebase a root, or mark a blob missing.
 *
 * Nothing in this class is exercised against a real account in this slice; it is
 * covered by tests against a local HTTP server that speaks the documented shape.
 */
export class HttpTransport implements CloudTransport {
  readonly kind = "http" as const;
  readonly stats: TransportStats = emptyStats();
  readonly #options: HttpTransportOptions;
  #rootPath = "/sync/v4/root";

  constructor(options: HttpTransportOptions) {
    this.#options = options;
  }

  #fetch(): typeof fetch {
    return this.#options.fetchImpl ?? fetch;
  }

  async #authorized(path: string, init: RequestInit = {}, retryOn401 = true): Promise<Response> {
    const token = await this.#options.tokens.getToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await this.#fetch()(`${this.#options.syncHost}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? 20_000),
    });
    if (response.status === 401 || response.status === 403) {
      if (retryOn401) {
        await this.#options.tokens.getToken({ force: true });
        return this.#authorized(path, init, false);
      }
      throw new ProtocolError("AUTH_REQUIRED", `authorized request to ${path} was rejected (${response.status})`);
    }
    return response;
  }

  async readRoot(): Promise<RootPointer> {
    this.stats.readRoot += 1;
    let response = await this.#authorized(this.#rootPath);
    if (response.status === 404 && this.#rootPath === "/sync/v4/root") {
      this.#rootPath = "/sync/v3/root";
      response = await this.#authorized(this.#rootPath);
    }
    if (!response.ok) {
      throw new ProtocolError("ROOT_UNREADABLE", `GET ${this.#rootPath} returned HTTP ${response.status}`);
    }
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProtocolError("ROOT_UNREADABLE", "root response was not JSON");
    }
    return parseRootPointer(parsed);
  }

  async readBlob(hash: string, fileName: string): Promise<Uint8Array> {
    this.stats.readBlob += 1;
    const response = await this.#authorized(`/sync/v3/files/${hash}`, { headers: { "rm-filename": fileName } });
    if (response.status === 404) throw new BlobNotFoundError(hash, fileName);
    if (!response.ok) throw new ProtocolError("TRANSPORT_ERROR", `GET blob ${hash.slice(0, 8)}… returned HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.stats.bytesRead += bytes.byteLength;
    const actual = sha256(bytes);
    if (actual !== hash) {
      throw new ProtocolError("BLOB_HASH_MISMATCH", `blob ${hash.slice(0, 8)}… arrived as ${actual.slice(0, 8)}…`);
    }
    return bytes;
  }

  async writeBlob(hash: string, fileName: string, bytes: Uint8Array): Promise<void> {
    this.stats.writeBlob += 1;
    this.stats.bytesWritten += bytes.byteLength;
    const response = await this.#authorized(`/sync/v3/files/${hash}`, {
      method: "PUT",
      headers: { "rm-filename": fileName, "x-goog-hash": `crc32c=${crc32cBase64(bytes)}` },
      body: bytes as unknown as RequestInit["body"],
    });
    if (response.status === 409 || response.status === 412) {
      throw new RootConflictError(response.status, "blob write rejected");
    }
    if (!response.ok) {
      throw new ProtocolError("TRANSPORT_ERROR", `PUT blob ${hash.slice(0, 8)}… returned HTTP ${response.status}`);
    }
  }

  async commitRoot(request: CommitRootRequest): Promise<RootPointer> {
    this.stats.commitRoot += 1;
    const response = await this.#authorized("/sync/v3/root", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hash: request.hash, generation: request.generation, broadcast: request.broadcast }),
    });
    if (response.status === 409 || response.status === 412) {
      throw new RootConflictError(response.status);
    }
    if (!response.ok) {
      throw new ProtocolError("TRANSPORT_ERROR", `PUT root returned HTTP ${response.status}`);
    }
    const parsed = (await response.json()) as unknown;
    const pointer = parseRootPointer({ schemaVersion: null, ...(parsed as object) });
    return pointer;
  }

  async missingBlobs(hashes: readonly string[]): Promise<string[]> {
    this.stats.missingBlobs += 1;
    const response = await this.#authorized("/sync/v3/check-files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: [...hashes] }),
    });
    if (!response.ok) return [...hashes];
    const parsed = (await response.json()) as { missingFiles?: unknown };
    return Array.isArray(parsed.missingFiles) ? (parsed.missingFiles.filter((value): value is string => typeof value === "string")) : [];
  }
}

/**
 * HTTP mode without a token: reading the library should still be able to say
 * "pair first" instead of failing to construct an engine, and every network call
 * raises AUTH_REQUIRED with the fix in the message.
 */
export class MissingAuthTransport implements CloudTransport {
  readonly kind = "http" as const;
  readonly stats = emptyStats();

  async readRoot(): Promise<RootPointer> {
    throw this.#error();
  }

  async readBlob(): Promise<Uint8Array> {
    throw this.#error();
  }

  async writeBlob(): Promise<void> {
    throw this.#error();
  }

  async commitRoot(): Promise<RootPointer> {
    throw this.#error();
  }

  #error(): ProtocolError {
    return new ProtocolError("AUTH_REQUIRED", "no device token configured: run `remarkable auth login --code <code>` or set REMARKABLE_DEVICE_TOKEN");
  }
}
