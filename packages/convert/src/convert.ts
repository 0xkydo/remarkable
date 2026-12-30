import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { ConversionError, Deadline, toConversionError, type ConversionErrorCode } from "./errors.js";
import { normalizeInput, resolveSettings, type ConvertInput, type ConvertOptions, type ResolvedSettings } from "./options.js";
import { collectDiagnostics, type RawDiagnostics } from "./page-diagnostics.js";
import { redactUrl } from "./redact.js";
import { settleInPage } from "./settle.js";
import { inspectPdfBytes, type PdfDiagnostics } from "./inspect.js";

export type WarningSeverity = "info" | "warn" | "error";

export interface ConversionWarning {
  code: string;
  severity: WarningSeverity;
  message: string;
  detail?: unknown;
}

export interface ConversionTimings {
  totalMs: number;
  navigationMs: number;
  settleMs: number;
  diagnosticsMs: number;
  printMs: number;
  inspectMs: number;
}

export interface PageDiagnosticsSummary {
  requestedUrl: string;
  finalUrl: string;
  title: string;
  lang: string;
  documentWidthCssPx: number;
  documentScrollWidthCssPx: number;
  documentHeightCssPx: number;
  bodyTextLength: number;
  headings: { level: number; text: string }[];
  horizontalOverflow: RawDiagnostics["horizontalOverflow"];
  clipped: RawDiagnostics["clipped"];
  fixedOrSticky: RawDiagnostics["fixedOrSticky"];
  tallBlocks: RawDiagnostics["tallBlocks"];
  images: RawDiagnostics["images"];
  media: { images: number; svg: number; canvas: number; video: number; iframes: number };
  fonts: { total: number; loaded: number; error: string[]; status: string };
  math: RawDiagnostics["math"];
  settle: { elapsedMs: number; domIdleReached: boolean; imagesTimedOut: number };
  network: { requests: number; blocked: { url: string; reason: string }[]; responseBytes: number };
  pageBreaks: RawDiagnostics["pageBreaks"];
}

export interface ConversionResult {
  pdf: Buffer;
  title: string;
  source: {
    input: ConvertInput["kind"];
    requested: string;
    finalUrl: string;
    httpStatus?: number;
    bytes: number;
    sha256: string;
  };
  settings: ResolvedSettings;
  diagnostics: { page: PageDiagnosticsSummary; pdf?: PdfDiagnostics };
  warnings: ConversionWarning[];
  timings: ConversionTimings;
}

const DETERMINISM_ARGS = [
  "--font-render-hinting=none",
  "--disable-lcd-text",
  "--force-color-profile=srgb",
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--disable-ipc-flooding-protection",
  "--hide-scrollbars",
  "--mute-audio",
];

const DETERMINISM_CSS = `
*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; transition-duration: 0s !important; transition-delay: 0s !important; caret-color: transparent !important; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
::-webkit-scrollbar { display: none !important; }
`;

/**
 * Opt-in reader transform. Never applied by default: the default output keeps
 * the page's own layout, which is what "accurate conversion" means here.
 */
const READER_CSS = `
body > header:not(:has(main)), nav, [role="navigation"], aside, .sidebar, .site-header, .site-footer, .cookie-banner, .newsletter, .ad, .advert, .share-buttons { display: none !important; }
html, body { background: #fff !important; }
body { max-width: 760px !important; margin: 0 auto !important; font-size: 17px !important; line-height: 1.55 !important; }
main, article { max-width: none !important; }
img, svg, video, canvas { max-width: 100% !important; height: auto !important; }
pre { white-space: pre-wrap !important; word-wrap: break-word !important; }
table { max-width: 100% !important; }
`;

const INLINE_ORIGIN = "https://inline.html2pdf.invalid";

let cachedBrowser: { browser: Browser; executablePath?: string } | null = null;

async function getBrowser(options: ConvertOptions): Promise<Browser> {
  if (options.browser?.instance) return options.browser.instance;
  const executablePath = options.browser?.executablePath;
  if (cachedBrowser && cachedBrowser.executablePath === executablePath && cachedBrowser.browser.isConnected()) {
    return cachedBrowser.browser;
  }
  if (cachedBrowser) {
    await cachedBrowser.browser.close().catch(() => undefined);
    cachedBrowser = null;
  }
  const browser = await chromium
    .launch({
      headless: options.browser?.headless ?? true,
      args: [...DETERMINISM_ARGS, ...(options.browser?.launchArgs ?? [])],
      ...(executablePath ? { executablePath } : {}),
    })
    .catch((error: unknown) => {
      throw new ConversionError("BROWSER_FAILED", `could not launch Chromium: ${(error as Error).message}`, "browser");
    });
  cachedBrowser = { browser, executablePath };
  return browser;
}

/** Closes the module's cached browser. Call it when a long-lived process exits. */
export async function closeBrowser(): Promise<void> {
  if (!cachedBrowser) return;
  const { browser } = cachedBrowser;
  cachedBrowser = null;
  await browser.close().catch(() => undefined);
}

function isPrivateAddress(address: string): boolean {
  if (isIPv4(address)) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (isIPv6(address)) {
    const lower = address.toLowerCase();
    return (
      lower === "::1" ||
      lower === "::" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe80") ||
      lower.startsWith("::ffff:127.") ||
      lower.startsWith("::ffff:10.")
    );
  }
  return false;
}

const dnsCache = new Map<string, Promise<string[]>>();

async function resolveHost(hostname: string): Promise<string[]> {
  if (isIPv4(hostname) || isIPv6(hostname)) return [hostname];
  const cached = dnsCache.get(hostname);
  if (cached) return cached;
  const promise = Promise.race([
    lookup(hostname, { all: true, verbatim: true }).then((entries) => entries.map((entry) => entry.address)),
    new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 1500)),
  ]).then(
    (addresses) => addresses,
    () => [],
  );
  dnsCache.set(hostname, promise);
  return promise;
}

interface GuardState {
  requests: number;
  blocked: { url: string; reason: string }[];
  responseBytes: number;
  inflight: number;
  lastActivity: number;
}

class NetworkGuard {
  readonly state: GuardState = { requests: 0, blocked: [], responseBytes: 0, inflight: 0, lastActivity: Date.now() };

  constructor(
    private readonly settings: ResolvedSettings,
    private readonly entryHostname: string | null,
    private readonly localEntry: boolean,
  ) {}

  async classify(rawUrl: string): Promise<string | null> {
    const url = new URL(rawUrl);
    if (!this.settings.allowedSchemes.includes(url.protocol)) {
      return `scheme ${url.protocol} not allowed`;
    }
    if (url.protocol === "file:") {
      if (this.settings.localFiles === "deny") return "local file access disabled";
      if (this.settings.localFiles === "auto" && !this.localEntry) return "local files blocked for remote pages";
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (this.settings.network === "allow") return null;

    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await resolveHost(hostname);
    const privateHost = addresses.length > 0 ? addresses.some(isPrivateAddress) : false;
    if (!privateHost) return null;
    if (this.entryHostname && hostname === this.entryHostname) return null;
    return "private network address";
  }
}

function mm(value: number): string {
  return `${Math.round(value * 100) / 100}mm`;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, stage: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ConversionError("TIMEOUT", `step timed out after ${Math.round(ms)}ms`, stage));
    }, ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    if (timer) clearTimeout(timer);
    promise.catch(() => undefined);
  }
}

function selectorSample(items: { selector: string }[], limit = 3): string {
  return items
    .slice(0, limit)
    .map((item) => item.selector)
    .join(", ");
}

function textCoverage(domText: string, pdfText: string): { coverage: number; missingChars: number } {
  const squash = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  // Character multisets survive letter-spacing, hyphenation, column reordering
  // and table cell order, and still shrink when text is actually dropped.
  const dom = squash(domText);
  const pdf = squash(pdfText);
  if (dom.length < 200) return { coverage: 1, missingChars: 0 };
  const available = new Map<string, number>();
  for (const char of pdf) available.set(char, (available.get(char) ?? 0) + 1);
  let matched = 0;
  for (const char of dom) {
    const left = available.get(char) ?? 0;
    if (left > 0) {
      available.set(char, left - 1);
      matched += 1;
    }
  }
  return { coverage: matched / dom.length, missingChars: dom.length - matched };
}

function deriveWarnings(page: RawDiagnostics, pdf: PdfDiagnostics | undefined, guard: NetworkGuard): ConversionWarning[] {
  const warnings: ConversionWarning[] = [];
  const warn = (code: string, severity: WarningSeverity, message: string, detail?: unknown) =>
    warnings.push({ code, severity, message, ...(detail === undefined ? {} : { detail }) });

  if (page.horizontalOverflow.length > 0) {
    warn(
      "HORIZONTAL_OVERFLOW",
      "warn",
      `${page.horizontalOverflow.length} element(s) extend past the printable width; their right edge will be cut off.`,
      { samples: page.horizontalOverflow.slice(0, 5) },
    );
  }
  if (page.clipped.length > 0) {
    warn(
      "CLIPPED_CONTENT",
      "warn",
      `${page.clipped.length} element(s) hide overflow with content inside (scroll/overflow:hidden boxes print only the visible part).`,
      { samples: page.clipped.slice(0, 5) },
    );
  }
  if (page.fixedOrSticky.length > 0) {
    warn(
      "STICKY_HEADER",
      "warn",
      `${page.fixedOrSticky.length} fixed/sticky element(s) will paint once at the top of the first page and can overlap the first paragraphs.`,
      { samples: page.fixedOrSticky.slice(0, 5) },
    );
  }
  const failedImages = page.images.filter((img) => img.reason === "decode-failed" || img.reason === "not-loaded");
  if (failedImages.length > 0) {
    warn(
      "IMAGE_FAILED",
      "warn",
      `${failedImages.length} image(s) never loaded; they will print as blank boxes.`,
      { samples: failedImages.slice(0, 5).map((img) => ({ src: redactUrl(img.src), reason: img.reason })) },
    );
  }
  const fontErrors = page.fonts.filter((font) => font.status === "error");
  if (fontErrors.length > 0) {
    warn("FONT_FAILED", "warn", `${fontErrors.length} web font(s) failed to load: ${fontErrors.slice(0, 3).map((font) => font.family).join(", ")}`);
  } else if (page.fontStatus === "loading") {
    warn("FONT_PENDING", "warn", "document.fonts.status was still 'loading' when the page was printed.");
  }
  if (page.math.katexErrors.length > 0) {
    warn("MATH_ERROR", "error", `KaTeX reported ${page.math.katexErrors.length} render error(s).`, { errors: page.math.katexErrors });
  }
  if (page.math.mathmlCollapsed > 0) {
    warn("MATH_COLLAPSED", "warn", `${page.math.mathmlCollapsed} MathML expression(s) rendered at zero size.`);
  }
  if (page.tallBlocks.length > 0) {
    warn(
      "TALL_BLOCK",
      "info",
      `${page.tallBlocks.length} block(s) are taller than one page; Chromium will split them without honouring break-inside where the block is not a table/flow root.`,
      { samples: page.tallBlocks.slice(0, 5) },
    );
  }
  if (page.iframeCount > 0) {
    warn("IFRAME", "warn", `${page.iframeCount} iframe(s) print as their first viewport only (no frame pagination).`);
  }
  if (guard.state.blocked.length > 0) {
    warn(
      "REQUEST_BLOCKED",
      "warn",
      `${guard.state.blocked.length} request(s) were blocked by the network policy; the page may be missing assets.`,
      { samples: guard.state.blocked.slice(0, 5) },
    );
  }
  if (page.bodyTextLength < 200 && page.imageCount === 0) {
    warn("LOW_TEXT", "warn", `page has very little text (${page.bodyTextLength} chars); a paywall, captcha or JS-only shell may have printed.`);
  }
  if (page.headings.length > 0 && pdf && pdf.outline.length === 0) {
    warn("OUTLINE_MISSING", "info", "headings exist but the PDF has no outline (bookmarks).");
  }
  if (pdf) {
    const coverage = textCoverage(page.bodyText, pdf.text);
    if (coverage.coverage < 0.98) {
      warn(
        "TEXT_LOSS",
        "warn",
        `${Math.round((1 - coverage.coverage) * 100)}% of the page's characters did not reach the PDF (a clipped block or a print rule that hides content).`,
        { coverage: Math.round(coverage.coverage * 1000) / 1000, missingChars: coverage.missingChars },
      );
    }
    if (pdf.totalTextChars === 0) {
      warn("NO_SELECTABLE_TEXT", "error", "the PDF has no extractable text (image-only output).");
    }
    if (pdf.blankPages.length > 0) {
      warn("BLANK_PAGE", "warn", `PDF pages ${pdf.blankPages.join(", ")} have neither text nor images.`);
    }
    const overflowPages = pdf.pages.filter((p) => p.textChars > 0 && p.textChars < 40);
    if (overflowPages.length > 0) {
      warn("SPARSE_PAGE", "info", `page(s) ${overflowPages.map((p) => p.index).join(", ")} carry almost no text (orphaned heading or pushed block).`);
    }
  }
  return warnings;
}

/** Converts one HTML document to a PDF buffer with diagnostics. */
export async function convertPdf(options: ConvertOptions): Promise<ConversionResult> {
  const input = normalizeInput(options.input as ConvertInput);
  const settings = resolveSettings({ ...options, input });
  const deadline = new Deadline(settings.timeouts.totalMs);
  const guard = new NetworkGuard(settings, input.kind === "url" ? hostOf(input.url) : null, input.kind !== "url" || input.url.startsWith("file:"));
  const timings: ConversionTimings = { totalMs: 0, navigationMs: 0, settleMs: 0, diagnosticsMs: 0, printMs: 0, inspectMs: 0 };
  const warnings: ConversionWarning[] = [];
  const stage = { name: "start" };
  let page: Page | null = null;
  let context: BrowserContext | null = null;

  const throwIfAborted = () => {
    if (options.signal?.aborted) throw new ConversionError("ABORTED", "conversion aborted", stage.name);
  };
  const fail = (code: ConversionErrorCode, message: string, detail?: unknown): never => {
    throw new ConversionError(code, message, stage.name, detail);
  };

  try {
    const browser = await getBrowser(options);
    throwIfAborted();

    context = await browser.newContext({
      viewport: { width: settings.viewportCss.width, height: settings.viewportCss.height },
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      locale: settings.locale,
      timezoneId: settings.timezoneId,
      colorScheme: settings.colorScheme,
      reducedMotion: "reduce",
      javaScriptEnabled: settings.javascript,
      serviceWorkers: "block",
      acceptDownloads: false,
      ...(settings.userAgent ? { userAgent: settings.userAgent } : {}),
    });
    context.setDefaultTimeout(settings.timeouts.navigationMs);
    context.setDefaultNavigationTimeout(settings.timeouts.navigationMs);

    await context.route("**/*", async (route) => {
      const rawUrl = route.request().url();
      try {
        guard.state.requests += 1;
        const reason = await guard.classify(rawUrl);
        if (reason) {
          guard.state.blocked.push({ url: redactUrl(rawUrl), reason });
          await route.abort("blockedbyclient").catch(() => undefined);
          return;
        }
        await route.continue().catch(() => undefined);
      } catch {
        await route.continue().catch(() => undefined);
      }
    });

    if (input.kind === "html") {
      const html = input.baseUrl
        ? injectBase(input.html, input.baseUrl)
        : input.html;
      await context.route(`${INLINE_ORIGIN}/**`, async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === "/" || pathname.endsWith(".html")) {
          await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
          return;
        }
        await route.fulfill({ status: 404, contentType: "text/plain", body: "not part of the inline document" });
      });
    }

    page = await context.newPage();
    page.on("request", () => {
      guard.state.inflight += 1;
      guard.state.lastActivity = Date.now();
    });
    page.on("requestfinished", (request) => {
      guard.state.inflight = Math.max(0, guard.state.inflight - 1);
      guard.state.lastActivity = Date.now();
      void request
        .sizes()
        .then((sizes) => {
          guard.state.responseBytes += sizes.responseBodySize;
        })
        .catch(() => undefined);
    });
    page.on("requestfailed", () => {
      guard.state.inflight = Math.max(0, guard.state.inflight - 1);
      guard.state.lastActivity = Date.now();
    });
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));

    stage.name = "navigation";
    const navStart = Date.now();
    const target = resolveTarget(input);
    const response = await withTimeout(
      page.goto(target.url, { waitUntil: "domcontentloaded", timeout: deadline.cap(settings.timeouts.navigationMs) }),
      deadline.cap(settings.timeouts.navigationMs) + 500,
      "navigation",
    ).catch((error: unknown) => {
      const err = error as Error;
      if (err instanceof ConversionError) throw err;
      if (/ERR_|NS_ERROR|net::/.test(err.message)) {
        fail("NAVIGATION_FAILED", `navigation failed: ${err.message.split("\n")[0]}`, { url: redactUrl(target.url) });
      }
      fail("TIMEOUT", `navigation timed out: ${err.message.split("\n")[0]}`, { url: redactUrl(target.url) });
    });
    timings.navigationMs = Date.now() - navStart;
    const httpStatus = /^https?:/i.test(target.url) ? response?.status() : undefined;
    if (httpStatus !== undefined && httpStatus >= 400 && !options.allowHttpErrors) {
      fail("HTTP_ERROR", `page responded with HTTP ${httpStatus}`, { status: httpStatus, url: redactUrl(target.url) });
    }
    deadline.check("after-navigation");
    throwIfAborted();

    if (options.waitForSelector) {
      stage.name = "wait-for-selector";
      await withTimeout(
        page.waitForSelector(options.waitForSelector, { state: "attached", timeout: deadline.cap(settings.timeouts.settleMs) }),
        deadline.cap(settings.timeouts.settleMs) + 250,
        "wait-for-selector",
      ).catch(() => {
        warnings.push({ code: "SELECTOR_MISSING", severity: "warn", message: `waitForSelector('${options.waitForSelector}') did not match in time.` });
      });
    }
    if (options.waitForFunction) {
      stage.name = "wait-for-function";
      await withTimeout(
        page.waitForFunction(options.waitForFunction, undefined, { timeout: deadline.cap(settings.timeouts.settleMs) }),
        deadline.cap(settings.timeouts.settleMs) + 250,
        "wait-for-function",
      ).catch(() => {
        warnings.push({ code: "FUNCTION_TIMEOUT", severity: "warn", message: "waitForFunction did not become true in time." });
      });
    }

    stage.name = "fonts";
    if (settings.settle.waitForFonts) {
      await withTimeout(
        page.evaluate(() => (document as Document & { fonts?: FontFaceSet }).fonts?.ready ?? Promise.resolve()),
        deadline.cap(settings.timeouts.fontsMs),
        "fonts",
      ).catch(() => {
        warnings.push({ code: "FONT_TIMEOUT", severity: "warn", message: "document.fonts.ready did not settle before the font timeout." });
      });
    }

    stage.name = "settle";
    const settleStart = Date.now();
    const settle = await withTimeout(
      page.evaluate(settleInPage, {
        maxMs: deadline.cap(Math.min(settings.settle.maxSettleMs, settings.timeouts.settleMs)),
        domIdleMs: settings.settle.domIdleMs,
        scrollToLoad: settings.settle.scrollToLoad,
        imageTimeoutMs: Math.min(settings.settle.imageTimeoutMs, settings.timeouts.imagesMs),
      }),
      deadline.cap(settings.timeouts.settleMs) + 1000,
      "settle",
    ).catch((error: unknown) => {
      warnings.push({ code: "SETTLE_TIMEOUT", severity: "warn", message: `page never settled: ${(error as Error).message}` });
      return { scrolled: false, imagesTotal: 0, imagesPending: 0, imagesTimedOut: 0, domIdleReached: false, elapsedMs: 0 };
    });

    await waitForNetworkQuiet(guard, settings.settle.networkIdleMs, deadline.cap(settings.timeouts.networkMs));
    if (settings.settle.extraWaitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, settings.settle.extraWaitMs));
    }
    timings.settleMs = Date.now() - settleStart;

    if (settings.readerMode) {
      await page.addStyleTag({ content: READER_CSS });
    }
    await page.addStyleTag({ content: DETERMINISM_CSS });
    if (options.metadata?.title || (input.kind === "html" && input.title)) {
      const title = options.metadata?.title ?? (input.kind === "html" ? input.title : undefined);
      if (title) await page.evaluate((value) => { document.title = value; }, title);
    }

    stage.name = "print-media";
    await page.emulateMedia({ media: "print", reducedMotion: "reduce" });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await page.evaluate(() => (document as Document & { fonts?: FontFaceSet }).fonts?.ready ?? Promise.resolve()).catch(() => undefined);
    await waitForNetworkQuiet(guard, Math.min(300, settings.settle.networkIdleMs), Math.min(2000, deadline.cap(settings.timeouts.networkMs)));

    stage.name = "diagnostics";
    const diagStart = Date.now();
    const raw = await withTimeout(page.evaluate(collectDiagnostics, { maxSamples: 8 }), deadline.cap(10_000), "diagnostics");
    timings.diagnosticsMs = Date.now() - diagStart;

    if (options.debug?.beforeScreenshotPath) {
      await page.screenshot({ path: options.debug.beforeScreenshotPath, fullPage: false }).catch(() => undefined);
    }
    if (options.debug?.htmlPath) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(options.debug.htmlPath, `<!-- ${redactUrl(page.url())} -->\n${await page.content()}`).catch(() => undefined);
    }

    stage.name = "print";
    deadline.check("print");
    throwIfAborted();
    const printStart = Date.now();
    const pdfBytes = await page.pdf({
      width: mm(settings.page.widthMm),
      height: mm(settings.page.heightMm),
      margin: {
        top: mm(settings.marginMm.topMm),
        right: mm(settings.marginMm.rightMm),
        bottom: mm(settings.marginMm.bottomMm),
        left: mm(settings.marginMm.leftMm),
      },
      printBackground: settings.printBackground,
      scale: settings.scale,
      preferCSSPageSize: false,
      outline: settings.outline,
      tagged: options.tagged ?? settings.outline,
      displayHeaderFooter: settings.headerFooter !== false,
      ...(settings.headerFooter
        ? {
            headerTemplate: settings.headerFooter.headerTemplate ?? "<span></span>",
            footerTemplate:
              settings.headerFooter.footerTemplate ??
              `<div style="width:100%;font-size:${settings.headerFooter.fontPt}pt;color:#555;text-align:center;">
                 <span class="pageNumber"></span> / <span class="totalPages"></span>
               </div>`,
          }
        : { headerTemplate: "<span></span>", footerTemplate: "<span></span>" }),
    });
    timings.printMs = Date.now() - printStart;

    let finalBytes: Uint8Array = new Uint8Array(pdfBytes);
    if (options.metadata) {
      stage.name = "metadata";
      finalBytes = await applyMetadata(finalBytes, options.metadata, warnings);
    }

    let pdfDiagnostics: PdfDiagnostics | undefined;
    if (options.inspect !== false) {
      stage.name = "inspect";
      const inspectStart = Date.now();
      try {
        pdfDiagnostics = await withTimeout(inspectPdfBytes(finalBytes), deadline.cap(30_000), "inspect");
      } catch (error) {
        warnings.push({ code: "INSPECT_UNAVAILABLE", severity: "info", message: `PDF.js inspection failed: ${(error as Error).message}` });
      }
      timings.inspectMs = Date.now() - inspectStart;
    }

    const pageDiagnostics: PageDiagnosticsSummary = {
      requestedUrl: redactUrl(target.url),
      finalUrl: redactUrl(raw.url),
      title: raw.title,
      lang: raw.lang,
      documentWidthCssPx: raw.documentWidth,
      documentScrollWidthCssPx: raw.documentScrollWidth,
      documentHeightCssPx: raw.documentHeight,
      bodyTextLength: raw.bodyTextLength,
      headings: raw.headings,
      horizontalOverflow: raw.horizontalOverflow,
      clipped: raw.clipped,
      fixedOrSticky: raw.fixedOrSticky,
      tallBlocks: raw.tallBlocks,
      images: raw.images.map((img) => ({ ...img, src: redactUrl(img.src) })),
      media: {
        images: raw.imageCount,
        svg: raw.svgCount,
        canvas: raw.canvasCount,
        video: raw.videoCount,
        iframes: raw.iframeCount,
      },
      fonts: {
        total: raw.fonts.length,
        loaded: raw.fonts.filter((font) => font.status === "loaded").length,
        error: raw.fonts.filter((font) => font.status === "error").map((font) => font.family),
        status: raw.fontStatus,
      },
      math: raw.math,
      settle: { elapsedMs: settle.elapsedMs, domIdleReached: settle.domIdleReached, imagesTimedOut: settle.imagesTimedOut },
      network: { requests: guard.state.requests, blocked: guard.state.blocked, responseBytes: guard.state.responseBytes },
      pageBreaks: raw.pageBreaks,
    };

    const allWarnings = [...warnings, ...deriveWarnings(raw, pdfDiagnostics, guard)];

    const buffer = Buffer.from(finalBytes);
    timings.totalMs = deadline.elapsed();

    return {
      pdf: buffer,
      title: raw.title || options.metadata?.title || "Untitled",
      source: {
        input: input.kind,
        requested: redactUrl(target.display),
        finalUrl: redactUrl(raw.url),
        ...(httpStatus === undefined ? {} : { httpStatus }),
        bytes: buffer.byteLength,
        sha256: createHash("sha256").update(buffer).digest("hex"),
      },
      settings,
      diagnostics: { page: pageDiagnostics, ...(pdfDiagnostics ? { pdf: pdfDiagnostics } : {}) },
      warnings: allWarnings,
      timings,
    };
  } catch (error) {
    throw toConversionError(error, stage.name);
  } finally {
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
  }
}

function hostOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return null;
  }
}

function injectBase(html: string, baseUrl: string): string {
  const tag = `<base href="${baseUrl.replace(/"/g, "&quot;")}">`;
  if (/<base\s/i.test(html)) return html;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (match) => `${match}\n${tag}`);
  return `${tag}\n${html}`;
}

function resolveTarget(input: ConvertInput): { url: string; display: string } {
  if (input.kind === "url") return { url: input.url, display: input.url };
  if (input.kind === "html") return { url: `${INLINE_ORIGIN}/document.html`, display: input.baseUrl ?? "inline-html" };
  const absolute = resolvePath(input.path);
  if (!existsSync(absolute)) {
    throw new ConversionError("INPUT_NOT_FOUND", `input file not found: ${input.path}`, "input");
  }
  return { url: pathToFileURL(absolute).toString(), display: absolute };
}

async function waitForNetworkQuiet(guard: NetworkGuard, idleMs: number, maxMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < maxMs) {
    const idleFor = Date.now() - guard.state.lastActivity;
    if (guard.state.inflight === 0 && idleFor >= idleMs) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, idleMs)));
  }
}

async function applyMetadata(
  bytes: Uint8Array,
  metadata: NonNullable<ConvertOptions["metadata"]>,
  warnings: ConversionWarning[],
): Promise<Uint8Array> {
  let pdfLib: any;
  try {
    pdfLib = await import(/* @vite-ignore */ "pdf-lib");
  } catch {
    warnings.push({
      code: "METADATA_UNAVAILABLE",
      severity: "warn",
      message: "pdf-lib is not installed; only the document title reached the PDF.",
    });
    return bytes;
  }
  try {
    const doc = await pdfLib.PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
    if (metadata.title) doc.setTitle(metadata.title);
    if (metadata.author) doc.setAuthor(metadata.author);
    if (metadata.subject) doc.setSubject(metadata.subject);
    if (metadata.keywords?.length) doc.setKeywords(metadata.keywords);
    doc.setProducer("html2pdf (Playwright/Chromium)");
    doc.setCreator("html2pdf");
    const saved = await doc.save();
    return new Uint8Array(saved);
  } catch (error) {
    warnings.push({ code: "METADATA_FAILED", severity: "warn", message: `could not rewrite PDF metadata: ${(error as Error).message}` });
    return bytes;
  }
}

export async function convertToFile(options: ConvertOptions & { outPath: string }): Promise<ConversionResult> {
  const result = await convertPdf(options);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(options.outPath, result.pdf);
  return result;
}

export type { ConvertOptions, ConvertInput, ResolvedSettings, PdfDiagnostics, RawDiagnostics };
