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

export function asEngineError(error: unknown, fallback: EngineErrorCode = "TRANSPORT_ERROR"): EngineError {
  if (error instanceof EngineError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new EngineError(fallback, message, { retryable: true, cause: error });
}
