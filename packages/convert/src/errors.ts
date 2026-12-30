export type ConversionErrorCode =
  | "INVALID_INPUT"
  | "INPUT_NOT_FOUND"
  | "UNSUPPORTED_SCHEME"
  | "BLOCKED_NETWORK"
  | "NAVIGATION_FAILED"
  | "HTTP_ERROR"
  | "TIMEOUT"
  | "ABORTED"
  | "PDF_FAILED"
  | "BROWSER_FAILED";

export class ConversionError extends Error {
  readonly code: ConversionErrorCode;
  readonly stage: string;
  readonly detail?: unknown;

  constructor(code: ConversionErrorCode, message: string, stage: string, detail?: unknown) {
    super(message);
    this.name = "ConversionError";
    this.code = code;
    this.stage = stage;
    this.detail = detail;
  }
}

export function isConversionError(value: unknown): value is ConversionError {
  return value instanceof ConversionError;
}

export function toConversionError(value: unknown, stage: string): ConversionError {
  if (isConversionError(value)) return value;
  const message = value instanceof Error ? value.message : String(value);
  return new ConversionError("PDF_FAILED", message, stage, value);
}

export class Deadline {
  readonly startedAt = Date.now();
  private readonly deadlineAt: number;

  constructor(readonly totalMs: number) {
    this.deadlineAt = this.startedAt + totalMs;
  }

  elapsed(): number {
    return Date.now() - this.startedAt;
  }

  remaining(): number {
    return Math.max(0, this.deadlineAt - Date.now());
  }

  expired(): boolean {
    return this.remaining() === 0;
  }

  /** Clamp a step budget to what is left of the total budget. */
  cap(stepMs: number): number {
    return Math.max(1, Math.min(stepMs, this.remaining()));
  }

  check(stage: string): void {
    if (this.expired()) {
      throw new ConversionError("TIMEOUT", `conversion deadline of ${this.totalMs}ms exceeded at ${stage}`, stage);
    }
  }
}
