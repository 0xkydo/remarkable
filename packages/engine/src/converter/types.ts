export type ConverterInput =
  | { kind: "file"; path: string }
  | { kind: "url"; url: string }
  | { kind: "html"; html: string; sourceUrl?: string };

export interface ConverterOptions {
  title?: string;
  pageSize?: "letter" | "a4";
  timeoutMs?: number;
}

export interface ConversionResult {
  pdf: Uint8Array;
  /** what produced this PDF, kept as document metadata */
  meta: { converter: string; source: string; title?: string; settings: Record<string, unknown> };
}

/**
 * The HTML entry point for the upload pipeline. The accurate Playwright
 * converter is delivered by a separate thread; this interface is the contract it
 * implements, and the pipeline treats its output as an ordinary PDF.
 */
export interface HtmlConverter {
  readonly name: string;
  convert(input: ConverterInput, options?: ConverterOptions): Promise<ConversionResult>;
}
