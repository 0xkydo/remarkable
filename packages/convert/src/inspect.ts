import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface PdfPageDiagnostics {
  index: number;
  widthPt: number;
  heightPt: number;
  widthMm: number;
  heightMm: number;
  textChars: number;
  wordCount: number;
  fonts: string[];
  linkCount: number;
  externalLinks: string[];
  internalLinkCount: number;
  imageCount: number;
}

export interface PdfDiagnostics {
  pageCount: number;
  pdfVersion: string;
  title: string;
  producer: string;
  creator: string;
  creationDate: string;
  outline: { title: string; level: number }[];
  fonts: { name: string; pages: number[] }[];
  pages: PdfPageDiagnostics[];
  totalTextChars: number;
  totalLinks: number;
  blankPages: number[];
  /** Concatenated page text, useful for completeness checks. */
  text: string;
}

export interface InspectOptions {
  maxPages?: number;
}

let pdfjsPromise: Promise<any> | null = null;

async function loadPdfjs(): Promise<any> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const modulePath = "pdfjs-dist/legacy/build/pdf.mjs";
      const pdfjs: any = await import(/* @vite-ignore */ modulePath);
      return pdfjs;
    })();
  }
  return pdfjsPromise;
}

function standardFontDataUrl(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve("pdfjs-dist/package.json");
    return `${join(dirname(pkg), "standard_fonts")}/`;
  } catch {
    return undefined;
  }
}

/**
 * Reads a produced PDF with PDF.js (a different engine from the producer).
 * Text, fonts, links and geometry come from the PDF itself; rasterization is
 * left to an external renderer (Poppler/PDFium) in the test harness.
 */
export async function inspectPdfBytes(bytes: Uint8Array, options: InspectOptions = {}): Promise<PdfDiagnostics> {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(bytes.byteLength);
  data.set(bytes);
  const doc = await pdfjs.getDocument({
    data,
    verbosity: 0,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    standardFontDataUrl: standardFontDataUrl(),
  }).promise;

  const maxPages = Math.max(1, Math.min(options.maxPages ?? doc.numPages, doc.numPages));
  const pages: PdfPageDiagnostics[] = [];
  const fontPages = new Map<string, Set<number>>();
  const outline: { title: string; level: number }[] = [];

  const walk = (items: any[], level: number) => {
    for (const item of items ?? []) {
      if (typeof item?.title === "string") outline.push({ title: item.title.trim(), level });
      if (Array.isArray(item?.items) && item.items.length) walk(item.items, level + 1);
    }
  };
  try {
    walk(await doc.getOutline(), 0);
  } catch {
    // A malformed outline must not fail inspection.
  }

  let totalTextChars = 0;
  let totalLinks = 0;
  const textParts: string[] = [];

  for (let p = 1; p <= maxPages; p++) {
    const page = await doc.getPage(p);
    const widthPt = Math.abs(page.view[2] - page.view[0]);
    const heightPt = Math.abs(page.view[3] - page.view[1]);

    const textContent = await page.getTextContent();
    let chars = 0;
    let words = 0;
    for (const item of textContent.items as any[]) {
      const str: string = item.str ?? "";
      const letters = str.replace(/\s+/g, "").length;
      chars += str.length;
      if (letters > 0) words += str.split(/\s+/).filter(Boolean).length;
      textParts.push(str);
    }

    let external: string[] = [];
    let internal = 0;
    try {
      const annotations = await page.getAnnotations({ intent: "display" });
      for (const annot of annotations as any[]) {
        if (annot?.subtype !== "Link") continue;
        if (typeof annot.url === "string" && annot.url) external.push(annot.url);
        else if (annot.dest || annot.destination) internal += 1;
      }
    } catch {
      // Annotations are optional; ignore extraction failures.
    }

    const fonts = new Set<string>();
    let imageCount = 0;
    try {
      const opList = await page.getOperatorList();
      const { OPS } = pdfjs;
      for (let i = 0; i < opList.fnArray.length; i++) {
        const fn = opList.fnArray[i];
        if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) imageCount += 1;
        if (fn !== OPS.setFont) continue;
        const fontId = opList.argsArray[i]?.[0];
        if (typeof fontId !== "string") continue;
        let name = fontId;
        try {
          const font: any = (page as any).commonObjs.get(fontId);
          name = font?.name || font?.fallbackName || fontId;
        } catch {
          // commonObjs may not be populated; keep the id.
        }
        fonts.add(name);
      }
    } catch {
      // Operator list failures are non-fatal.
    }
    for (const name of fonts) {
      const set = fontPages.get(name) ?? new Set<number>();
      set.add(p);
      fontPages.set(name, set);
    }

    pages.push({
      index: p,
      widthPt: Math.round(widthPt * 100) / 100,
      heightPt: Math.round(heightPt * 100) / 100,
      widthMm: Math.round((widthPt / 72) * 25.4 * 100) / 100,
      heightMm: Math.round((heightPt / 72) * 25.4 * 100) / 100,
      textChars: chars,
      wordCount: words,
      fonts: [...fonts],
      linkCount: external.length + internal,
      externalLinks: external.slice(0, 20),
      internalLinkCount: internal,
      imageCount,
    });
    totalTextChars += chars;
    totalLinks += external.length + internal;
    await page.cleanup();
  }

  let meta: any = {};
  try {
    meta = (await doc.getMetadata()).info ?? {};
  } catch {
    meta = {};
  }

  const blankPages = pages.filter((page) => page.textChars < 20 && page.imageCount === 0).map((page) => page.index);

  const result: PdfDiagnostics = {
    pageCount: doc.numPages,
    pdfVersion: typeof doc._pdfInfo?.pdfFormatVersion === "string" ? doc._pdfInfo.pdfFormatVersion : "",
    title: meta.Title ?? "",
    producer: meta.Producer ?? "",
    creator: meta.Creator ?? "",
    creationDate: meta.CreationDate ?? "",
    outline,
    fonts: [...fontPages.entries()].map(([name, set]) => ({ name, pages: [...set].sort((a, b) => a - b) })),
    pages,
    totalTextChars,
    totalLinks,
    blankPages,
    text: textParts.join(" "),
  };
  await doc.destroy();
  return result;
}
