import { BoundedQueue } from "./queue.js";
import { EngineError } from "../errors.js";
import {
  hardFailureWarnings,
  type ConversionProvenance,
  type ConversionResult,
  type ConversionWarning,
  type ConverterInput,
  type ConverterOptions,
  type HtmlConverter,
  type PagePreset,
} from "./types.js";

export interface PlaywrightConverterOptions {
  /** how many conversions may run at once; printing is CPU bound */
  concurrency?: number;
  /** page box used when the caller does not choose one */
  defaultPage?: PagePreset;
  defaultMarginMm?: number;
  /** hard wall-clock budget per conversion */
  timeoutMs?: number;
  inspect?: boolean;
  /**
   * Points Playwright at the app-owned browser before each launch (see
   * BrowserManager); a launch failure without a browser is mapped to
   * BROWSER_MISSING so the UI can offer the one-time download.
   */
  prepareBrowser?: () => void;
  /** tells the engine to suggest the browser download when conversion fails for that reason */
  onBrowserMissing?: () => void;
}

type ConvertModule = typeof import("@remarkable/convert");

let modulePromise: Promise<ConvertModule> | null = null;

/** Whether the lazily imported converter (and therefore Playwright) has been loaded. */
export function isConverterModuleLoaded(): boolean {
  return modulePromise !== null;
}

const loadConvert = (): Promise<ConvertModule> => {
  modulePromise ??= import("@remarkable/convert").catch((error: unknown) => {
    modulePromise = null;
    throw new EngineError(
      "CONVERTER_FAILED",
      `the HTML converter is not installed (run \`pnpm install\` and \`pnpm exec playwright install chromium\`): ${error instanceof Error ? error.message : String(error)}`,
      { retryable: false, cause: error },
    );
  });
  return modulePromise;
};

/**
 * Production HTML → PDF, on top of the vendored Playwright converter.
 *
 * One Chromium instance per process (the module caches it), one context per
 * conversion, and a bounded queue so a burst of sends cannot pin every core.
 * `close()` releases the browser; the engine calls it on shutdown.
 */
export class PlaywrightHtmlConverter implements HtmlConverter {
  readonly name = "playwright-chromium";
  readonly #queue: BoundedQueue;
  readonly #options: PlaywrightConverterOptions;

  constructor(options: PlaywrightConverterOptions = {}) {
    this.#options = options;
    this.#queue = new BoundedQueue(options.concurrency ?? 2);
  }

  stats(): { queued: number; running: number; completed: number; failed: number } {
    return this.#queue.stats();
  }

  async convert(input: ConverterInput, options: ConverterOptions = {}): Promise<ConversionResult> {
    return this.#queue.run(async () => this.#convert(input, options));
  }

  async #convert(input: ConverterInput, options: ConverterOptions): Promise<ConversionResult> {
    const convertModule = await loadConvert();
    this.#options.prepareBrowser?.();
    const startedAt = Date.now();
    const warnings: ConversionWarning[] = [];
    const page = options.page ?? this.#options.defaultPage ?? "rm-2";
    const convertInput =
      input.kind === "url"
        ? { kind: "url" as const, url: input.url }
        : input.kind === "file"
          ? { kind: "file" as const, path: input.path }
          : { kind: "html" as const, html: input.html, ...(input.sourceUrl === undefined ? {} : { baseUrl: input.sourceUrl }) };

    let result: Awaited<ReturnType<ConvertModule["convertPdf"]>>;
    try {
      result = await convertModule.convertPdf({
        input: convertInput,
        page,
        marginMm: options.marginMm ?? this.#options.defaultMarginMm ?? 10,
        readerMode: options.readerMode ?? false,
        inspect: options.inspect ?? this.#options.inspect ?? true,
        timeouts: { totalMs: options.timeoutMs ?? this.#options.timeoutMs ?? 45_000 },
        allowHttpErrors: options.allowHttpErrors ?? false,
        ...(options.waitForSelector === undefined ? {} : { waitForSelector: options.waitForSelector }),
        onWarning: (warning) => {
          const mapped: ConversionWarning = { code: warning.code, severity: warning.severity, message: warning.message };
          warnings.push(mapped);
          options.onWarning?.(mapped);
        },
      });
    } catch (error) {
      const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "CONVERSION_FAILED";
      const message = error instanceof Error ? error.message : String(error);
      if (code === "BROWSER_FAILED" && /Executable doesn't exist|executablePath|is not found at/i.test(message)) {
        this.#options.onBrowserMissing?.();
        throw new EngineError(
          "BROWSER_MISSING",
          "HTML conversion needs its Chromium download (one time, about 130 MB). Download it from Add HTML, or run `remarkable browser install`.",
          { retryable: false, details: { code: "BROWSER_MISSING", needsBrowserInstall: true, warnings }, cause: error },
        );
      }
      throw new EngineError("CONVERTER_FAILED", `${code}: ${message}`, {
        retryable: code === "TIMEOUT" || code === "BROWSER_FAILED",
        details: { code, stage: (error as { stage?: unknown }).stage, warnings },
        cause: error,
      });
    }

    const pdf = new Uint8Array(result.pdf);
    const finishedAt = Date.now();
    const merged = mergeWarnings(result.warnings, warnings);
    const pageCount = result.diagnostics.pdf?.pageCount ?? null;
    const provenance: ConversionProvenance = {
      converter: this.name,
      input: input.kind,
      source: result.source.requested,
      finalUrl: result.source.finalUrl,
      ...(result.source.httpStatus === undefined ? {} : { httpStatus: result.source.httpStatus }),
      sourceBytes: result.source.bytes,
      sourceSha256: result.source.sha256,
      title: result.title,
      settings: {
        page: {
          preset: result.settings.page.preset,
          widthMm: result.settings.page.widthMm,
          heightMm: result.settings.page.heightMm,
          widthCssPx: result.settings.page.widthCssPx,
          heightCssPx: result.settings.page.heightCssPx,
        },
        marginMm: result.settings.marginMm,
        viewportCss: result.settings.viewportCss,
        scale: result.settings.scale,
        readerMode: result.settings.readerMode,
        outline: result.settings.outline,
        tagged: result.settings.tagged,
        network: result.settings.network,
      },
      warnings: merged,
      timings: result.timings as unknown as Record<string, number>,
      pageCount,
      startedAt,
      finishedAt,
    };

    if (pdf.byteLength === 0 || pageCount === 0) {
      throw new EngineError("CONVERTER_FAILED", "the converter produced an empty PDF", {
        retryable: true,
        details: { code: "CONVERSION_EMPTY", warnings: merged },
      });
    }
    const hard = hardFailureWarnings(merged);
    if (hard.length > 0) {
      throw new EngineError("CONVERTER_FAILED", `${hard.map((warning) => warning.code).join(", ")}: ${hard[0]!.message}`, {
        retryable: false,
        details: { code: hard[0]!.code, warnings: merged },
      });
    }

    return {
      pdf,
      provenance,
      meta: {
        converter: this.name,
        source: result.source.requested,
        title: result.title,
        settings: {
          page: result.settings.page.preset,
          marginMm: result.settings.marginMm,
          viewportCss: result.settings.viewportCss,
          scale: result.settings.scale,
          readerMode: result.settings.readerMode,
          network: result.settings.network,
        },
      },
    };
  }

  async close(): Promise<void> {
    this.#queue.close();
    const loaded = modulePromise;
    modulePromise = null;
    if (loaded === null) return;
    try {
      const convertModule = await loaded;
      await convertModule.closeBrowser();
    } catch {
      // a browser that never launched needs no teardown
    }
  }
}

function mergeWarnings(fromResult: readonly { code: string; severity: string; message: string }[], streamed: readonly ConversionWarning[]): ConversionWarning[] {
  const seen = new Set<string>();
  const merged: ConversionWarning[] = [];
  for (const warning of [...streamed, ...fromResult.map((entry) => ({ code: entry.code, severity: entry.severity as ConversionWarning["severity"], message: entry.message }))]) {
    const key = `${warning.code}:${warning.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(warning);
  }
  return merged;
}
