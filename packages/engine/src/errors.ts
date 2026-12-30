export type EngineErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "FOLDER_NOT_FOUND"
  | "AUTH_REQUIRED"
  | "TRANSPORT_ERROR"
  | "BLOB_MISSING"
  | "BLOB_HASH_MISMATCH"
  | "ROOT_UNREADABLE"
  | "UNSUPPORTED_SCHEMA"
  | "ROOT_COMMIT_EXHAUSTED"
  | "ROOT_READBACK_MISSING"
  | "CONVERTER_FAILED"
  | "BROWSER_MISSING"
  | "BROWSER_INSTALL_FAILED"
  | "BROWSER_INSTALL_UNAVAILABLE"
  | "SECRETS_UNAVAILABLE"
  | "PENDING"
  | "STORE_ERROR";

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;
  constructor(code: EngineErrorCode, message: string, options: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {}) {
    super(message);
    this.name = "EngineError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

export function isRetryableError(error: unknown): boolean {
  if (error instanceof EngineError) return error.retryable;
  return false;
}

const KNOWN_CODES = new Set<string>([
  "INVALID_INPUT",
  "NOT_FOUND",
  "FOLDER_NOT_FOUND",
  "AUTH_REQUIRED",
  "TRANSPORT_ERROR",
  "BLOB_MISSING",
  "BLOB_HASH_MISMATCH",
  "ROOT_UNREADABLE",
  "UNSUPPORTED_SCHEMA",
  "ROOT_COMMIT_EXHAUSTED",
  "ROOT_READBACK_MISSING",
  "CONVERTER_FAILED",
  "BROWSER_MISSING",
  "BROWSER_INSTALL_FAILED",
  "BROWSER_INSTALL_UNAVAILABLE",
  "SECRETS_UNAVAILABLE",
  "PENDING",
  "STORE_ERROR",
]);

export function asEngineError(error: unknown, fallback: EngineErrorCode = "TRANSPORT_ERROR"): EngineError {
  if (error instanceof EngineError) return error;
  // a protocol error keeps its own code (AUTH_REQUIRED must not be reported as a
  // confusing "root unreadable")
  const inner = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : null;
  const code = inner !== null && KNOWN_CODES.has(inner) ? (inner as EngineErrorCode) : fallback;
  const message = error instanceof Error ? error.message : String(error);
  return new EngineError(code, message, { retryable: code !== "AUTH_REQUIRED", cause: error });
}
