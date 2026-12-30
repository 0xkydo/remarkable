export class ProtocolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}

export class UnsupportedIndexVersionError extends ProtocolError {
  readonly schemaVersion: string;
  constructor(version: string) {
    super("UNSUPPORTED_INDEX_VERSION", `index schema version ${version} is not 3 or 4`);
    this.name = "UnsupportedIndexVersionError";
    this.schemaVersion = version;
  }
}

export class HashMismatchError extends ProtocolError {
  constructor(expected: string, actual: string) {
    super("HASH_MISMATCH", `blob hash mismatch: expected ${expected}, computed ${actual}`);
    this.name = "HashMismatchError";
  }
}

/** The root generation moved under us (409/412). Callers reread and rebase. */
export class RootConflictError extends ProtocolError {
  readonly status: number;
  constructor(status: number, detail?: string) {
    super("ROOT_CONFLICT", `root commit rejected with a generation conflict (HTTP ${status})${detail ? `: ${detail}` : ""}`);
    this.name = "RootConflictError";
    this.status = status;
  }
}

export class BlobNotFoundError extends ProtocolError {
  readonly hash: string;
  readonly fileName: string;
  constructor(hash: string, fileName: string) {
    super("BLOB_NOT_FOUND", `blob ${hash} (${fileName}) is not retrievable`);
    this.name = "BlobNotFoundError";
    this.hash = hash;
    this.fileName = fileName;
  }
}

export function isProtocolError(err: unknown): err is ProtocolError {
  return err instanceof ProtocolError;
}
