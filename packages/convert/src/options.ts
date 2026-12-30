import { ConversionError } from "./errors.js";
import { redactUrl } from "./redact.js";

export const CSS_PX_PER_MM = 96 / 25.4;

export type PagePreset = "a4" | "letter" | "rm-2" | "rm-paper-pro";

export interface PageSizeMm {
  widthMm: number;
  heightMm: number;
}

export interface PageSelection extends PageSizeMm {
  preset: PagePreset | "custom";
}

export interface MarginMm {
  topMm: number;
  rightMm: number;
  bottomMm: number;
  leftMm: number;
}

/**
 * Physical page sizes. `rm-2` matches the reMarkable 1/2 panel
 * (1404x1872 px at 226 dpi) and `rm-paper-pro` the Paper Pro panel
 * (1620x2160 px at 229 dpi), so one CSS px of source text stays a
 * predictable physical size on the device.
 */
const PAGE_PRESETS: Record<PagePreset, PageSizeMm> = {
  a4: { widthMm: 210, heightMm: 297 },
  letter: { widthMm: 215.9, heightMm: 279.4 },
  "rm-2": { widthMm: 157.71, heightMm: 210.36 },
  "rm-paper-pro": { widthMm: 179.78, heightMm: 239.68 },
};

export type ConvertInput =
  | { kind: "url"; url: string }
  | { kind: "file"; path: string }
  | { kind: "html"; html: string; baseUrl?: string; title?: string };

export type NetworkPolicy = "entry-host" | "allow" | "deny";
export type LocalFilePolicy = "auto" | "allow" | "deny";

export interface TimeoutOptions {
  /** Hard wall-clock budget for the whole conversion. */
  totalMs: number;
  navigationMs: number;
  fontsMs: number;
  imagesMs: number;
  networkMs: number;
  settleMs: number;
}

export interface SettleOptions {
  /** Required quiet window with no in-flight requests before printing. */
  networkIdleMs: number;
  /** Required quiet window with no DOM mutations before printing. */
  domIdleMs: number;
  /** Scroll through the document first so lazy images / IO content load. */
  scrollToLoad: boolean;
  /** Upper bound for the whole settle phase. */
  maxSettleMs: number;
  /** Per-image wait when `img.complete` is still false. */
  imageTimeoutMs: number;
  waitForFonts: boolean;
  /** Extra fixed wait after settling (last resort, non-zero hurts determinism). */
  extraWaitMs: number;
}

export interface MetadataOptions {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string[];
}

export interface HeaderFooterOptions {
  headerTemplate?: string;
  footerTemplate?: string;
  showPageNumbers: boolean;
  fontPt: number;
}

export interface BrowserOptions {
  /** Reuse this Playwright Browser instead of the module's cached launch. */
  instance?: import("playwright").Browser;
  executablePath?: string;
  headless?: boolean;
  launchArgs?: string[];
}

export interface ConvertOptions {
  input: ConvertInput;
  page?: PagePreset | PageSizeMm;
  marginMm?: number | Partial<MarginMm>;
  /** Chromium print scale, 0.1-2. 1 = CSS px at 96 dpi. */
  scale?: number;
  /** Opt-in reader transform (hides chrome, constrains measure, enlarges body text). */
  readerMode?: boolean;
  javascript?: boolean;
  printBackground?: boolean;
  /** Emit PDF outline entries from headings (Chromium 122+). */
  outline?: boolean;
  headerFooter?: HeaderFooterOptions | false;
  metadata?: MetadataOptions;
  timeouts?: Partial<TimeoutOptions>;
  settle?: Partial<SettleOptions>;
  waitForSelector?: string;
  waitForFunction?: string;
  network?: NetworkPolicy;
  localFiles?: LocalFilePolicy;
  allowedSchemes?: string[];
  locale?: string;
  timezoneId?: string;
  colorScheme?: "light" | "dark";
  userAgent?: string;
  /** Emit a tagged (accessible) PDF. Defaults to `outline`, which Chromium requires for bookmarks. */
  tagged?: boolean;
  /** Print Chromium's error page for 4xx/5xx instead of failing the conversion. */
  allowHttpErrors?: boolean;
  /** Run PDF.js inspection on the result (dynamic import; optional dependency). */
  inspect?: boolean;
  signal?: AbortSignal;
  browser?: BrowserOptions;
  /** Writes the pre-print screenshot / DOM snapshot; useful when debugging a page. */
  debug?: { beforeScreenshotPath?: string; htmlPath?: string };
  /** Called with every parsed page warning, for streaming logs. */
  onWarning?: (warning: { code: string; severity: "info" | "warn" | "error"; message: string }) => void;
}

export interface ResolvedSettings {
  page: {
    preset: PagePreset | "custom";
    widthMm: number;
    heightMm: number;
    widthCssPx: number;
    heightCssPx: number;
  };
  marginMm: MarginMm;
  /** Printable area in CSS px, used as the deterministic viewport. */
  viewportCss: { width: number; height: number };
  scale: number;
  media: "print";
  printBackground: boolean;
  outline: boolean;
  tagged: boolean;
  headerFooter: false | HeaderFooterOptions;
  readerMode: boolean;
  javascript: boolean;
  locale: string;
  timezoneId: string;
  colorScheme: "light" | "dark";
  userAgent?: string;
  network: NetworkPolicy;
  localFiles: LocalFilePolicy;
  allowedSchemes: string[];
  settle: SettleOptions;
  timeouts: TimeoutOptions;
}

const DEFAULT_TIMEOUTS: TimeoutOptions = {
  totalMs: 45_000,
  navigationMs: 30_000,
  fontsMs: 5_000,
  imagesMs: 8_000,
  networkMs: 6_000,
  settleMs: 8_000,
};

const DEFAULT_SETTLE: SettleOptions = {
  networkIdleMs: 500,
  domIdleMs: 400,
  scrollToLoad: true,
  maxSettleMs: 8_000,
  imageTimeoutMs: 6_000,
  waitForFonts: true,
  extraWaitMs: 0,
};

export function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function mmToCssPx(mm: number): number {
  return round(mm * CSS_PX_PER_MM, 2);
}

function resolvePage(page: ConvertOptions["page"]): PageSelection {
  if (page === undefined) return { preset: "rm-2", ...PAGE_PRESETS["rm-2"] };
  if (typeof page === "string") {
    const preset = PAGE_PRESETS[page];
    if (!preset) throw new ConversionError("INVALID_INPUT", `unknown page preset: ${page}`, "options");
    return { preset: page, ...preset };
  }
  if (!(page.widthMm > 0) || !(page.heightMm > 0)) {
    throw new ConversionError("INVALID_INPUT", "custom page needs positive widthMm and heightMm", "options");
  }
  return { preset: "custom", widthMm: page.widthMm, heightMm: page.heightMm };
}

function resolveMargins(margin: ConvertOptions["marginMm"]): MarginMm {
  if (margin === undefined) return { topMm: 10, rightMm: 10, bottomMm: 10, leftMm: 10 };
  if (typeof margin === "number") {
    if (!(margin >= 0)) throw new ConversionError("INVALID_INPUT", "marginMm must be >= 0", "options");
    return { topMm: margin, rightMm: margin, bottomMm: margin, leftMm: margin };
  }
  const base = { topMm: 10, rightMm: 10, bottomMm: 10, leftMm: 10 };
  return {
    topMm: margin.topMm ?? base.topMm,
    rightMm: margin.rightMm ?? base.rightMm,
    bottomMm: margin.bottomMm ?? base.bottomMm,
    leftMm: margin.leftMm ?? base.leftMm,
  };
}

export function resolveSettings(options: ConvertOptions): ResolvedSettings {
  const page = resolvePage(options.page);
  const marginMm = resolveMargins(options.marginMm);
  const contentWidthMm = page.widthMm - marginMm.leftMm - marginMm.rightMm;
  const contentHeightMm = page.heightMm - marginMm.topMm - marginMm.bottomMm;
  if (contentWidthMm < 20 || contentHeightMm < 20) {
    throw new ConversionError("INVALID_INPUT", "margins leave no printable area", "options");
  }
  const scale = options.scale ?? 1;
  if (!(scale >= 0.1 && scale <= 2)) {
    throw new ConversionError("INVALID_INPUT", "scale must be between 0.1 and 2", "options");
  }
  const timeoutOverrides = options.timeouts ?? {};
  const timeouts: TimeoutOptions = {
    ...DEFAULT_TIMEOUTS,
    ...timeoutOverrides,
    totalMs: timeoutOverrides.totalMs ?? DEFAULT_TIMEOUTS.totalMs,
  };
  // A per-step timeout must never exceed the total budget.
  for (const key of ["navigationMs", "fontsMs", "imagesMs", "networkMs", "settleMs"] as const) {
    if (timeouts[key] > timeouts.totalMs) timeouts[key] = timeouts.totalMs;
  }
  const settle: SettleOptions = { ...DEFAULT_SETTLE, ...options.settle };
  if (settle.maxSettleMs > timeouts.totalMs) settle.maxSettleMs = timeouts.totalMs;

  const input = options.input;
  const inputIsLocal = input.kind === "file" || input.kind === "html";

  return {
    page: {
      preset: page.preset,
      widthMm: page.widthMm,
      heightMm: page.heightMm,
      widthCssPx: mmToCssPx(page.widthMm),
      heightCssPx: mmToCssPx(page.heightMm),
    },
    marginMm,
    viewportCss: {
      width: Math.max(320, Math.round(mmToCssPx(contentWidthMm))),
      height: Math.max(400, Math.round(mmToCssPx(contentHeightMm))),
    },
    scale,
    media: "print",
    printBackground: options.printBackground ?? true,
    outline: options.outline ?? true,
    // Chromium only emits the document outline when the PDF is also tagged.
    tagged: options.tagged ?? options.outline ?? true,
    headerFooter:
      options.headerFooter === false || options.headerFooter === undefined
        ? false
        : options.headerFooter,
    readerMode: options.readerMode ?? false,
    javascript: options.javascript ?? true,
    locale: options.locale ?? "en-US",
    timezoneId: options.timezoneId ?? "UTC",
    colorScheme: options.colorScheme ?? "light",
    ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
    network: options.network ?? "entry-host",
    localFiles: options.localFiles ?? (inputIsLocal ? "auto" : "auto"),
    allowedSchemes: options.allowedSchemes ?? ["http:", "https:", "file:", "data:", "blob:", "about:"],
    settle,
    timeouts,
  };
}

/** Normalizes a string input into a typed input descriptor. */
export function normalizeInput(input: string | ConvertInput): ConvertInput {
  if (typeof input !== "string") return input;
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return { kind: "url", url: trimmed };
  if (/^file:\/\//i.test(trimmed)) return { kind: "url", url: trimmed };
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed)) {
    throw new ConversionError("UNSUPPORTED_SCHEME", `unsupported input scheme: ${redactUrl(trimmed)}`, "input");
  }
  if (trimmed.startsWith("<")) return { kind: "html", html: trimmed };
  return { kind: "file", path: trimmed };
}
