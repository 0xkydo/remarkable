export type ConverterInput =
  | { kind: "file"; path: string }
  | { kind: "url"; url: string }
  | { kind: "html"; html: string; sourceUrl?: string };

/** Page presets the converter understands. `rm-2` is the device-native default. */
export type PagePreset = "rm-2" | "a4" | "letter" | "rm-paper-pro";

export interface ConverterOptions {
  title?: string;
  /** physical page box; defaults to the device-native rm-2 panel */
  page?: PagePreset;
  marginMm?: number;
  /** opt-in reflow; faithful source layout stays the default */
  readerMode?: boolean;
  timeoutMs?: number;
  inspect?: boolean;
  allowHttpErrors?: boolean;
  waitForSelector?: string;
  /** called with every warning as it is parsed, for streaming UI progress */
  onWarning?: (warning: ConversionWarning) => void;
}

export interface ConversionWarning {
  code: string;
  severity: "info" | "warn" | "error";
  message: string;
  detail?: unknown;
}

/**
 * Everything needed to reproduce, audit and explain one conversion. Persisted
 * locally on the upload operation and on the item, so a later reader can see
 * which page box produced the PDF and what the renderer was unsure about.
 */
export interface ConversionProvenance {
  converter: string;
  input: "url" | "file" | "html";
  /** redacted request target: scheme/host/path, no credentials or query */
  source: string;
  finalUrl: string;
  httpStatus?: number;
  sourceBytes: number;
  sourceSha256: string;
  title: string;
  settings: ResolvedConversionSettings;
  warnings: ConversionWarning[];
  timings: Record<string, number>;
  pageCount: number | null;
  startedAt: number;
  finishedAt: number;
}

export interface ResolvedConversionSettings {
  page: { preset: string; widthMm: number; heightMm: number; widthCssPx: number; heightCssPx: number };
  marginMm: { topMm: number; rightMm: number; bottomMm: number; leftMm: number };
  viewportCss: { width: number; height: number };
  scale: number;
  readerMode: boolean;
  outline: boolean;
  tagged: boolean;
  network: string;
  keyboardFreeDetail?: Record<string, unknown>;
}

export interface ConversionResult {
  pdf: Uint8Array;
  provenance: ConversionProvenance;
  /** kept for the trivial converter and for cheap assertions */
  meta: { converter: string; source: string; title?: string; settings: Record<string, unknown> };
}

/** Warning codes that must stop an upload instead of sending a bad PDF. */
export const HARD_FAILURE_CODES: readonly string[] = ["NO_SELECTABLE_TEXT", "CONVERSION_EMPTY"];

export function hardFailureWarnings(warnings: readonly ConversionWarning[]): ConversionWarning[] {
  return warnings.filter((warning) => HARD_FAILURE_CODES.includes(warning.code));
}

/**
 * The HTML entry point for the upload pipeline. Whatever implements this, the
 * send pipeline treats its output as an ordinary PDF.
 */
export interface HtmlConverter {
  readonly name: string;
  convert(input: ConverterInput, options?: ConverterOptions): Promise<ConversionResult>;
  /** release any process-wide resources (a browser, a queue) with the engine */
  close?(): Promise<void>;
  /** bounded-work diagnostics for the status endpoint */
  stats?(): { queued: number; running: number; completed: number; failed: number };
}
