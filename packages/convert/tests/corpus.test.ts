import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeBrowser, convertPdf, type ConversionResult } from "../src/index.js";
import { ConversionError } from "../src/errors.js";
import { fixturePath, resolvePython, startFixtureServer, type FixtureServer } from "./server.js";

const run = promisify(execFile);
const PYTHON = resolvePython();

const OUT = join(process.cwd(), "out");
const RENDERS = join(OUT, "renders");
const results: Record<string, ConversionResult> = {};
const timings: Record<string, { ms: number; bytes: number; pages: number }> = {};
let server: FixtureServer;

const codes = (result: ConversionResult) => result.warnings.map((warning) => warning.code);

async function save(name: string, result: ConversionResult): Promise<void> {
  results[name] = result;
  await writeFile(join(OUT, `${name}.pdf`), result.pdf);
  timings[name] = { ms: result.timings.totalMs, bytes: result.source.bytes, pages: result.diagnostics.pdf?.pageCount ?? 0 };
}

function convert(name: string, input: Parameters<typeof convertPdf>[0]["input"], extra: Record<string, unknown> = {}) {
  return convertPdf({
    input,
    debug: { beforeScreenshotPath: join(RENDERS, `${name}-before.png`) },
    ...extra,
  });
}

beforeAll(async () => {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(RENDERS, { recursive: true });
  server = await startFixtureServer();
});

afterAll(async () => {
  const index = Object.entries(results).map(([name, result]) => ({
    name,
    source: result.source,
    settings: result.settings,
    timings: result.timings,
    pdf: result.diagnostics.pdf
      ? {
          pageCount: result.diagnostics.pdf.pageCount,
          totalTextChars: result.diagnostics.pdf.totalTextChars,
          totalLinks: result.diagnostics.pdf.totalLinks,
          outline: result.diagnostics.pdf.outline.length,
          fonts: result.diagnostics.pdf.fonts.map((font) => font.name),
          blankPages: result.diagnostics.pdf.blankPages,
          pages: result.diagnostics.pdf.pages.map((page) => ({ index: page.index, textChars: page.textChars, links: page.linkCount, images: page.imageCount })),
        }
      : null,
    page: {
      title: result.diagnostics.page.title,
      bodyTextLength: result.diagnostics.page.bodyTextLength,
      images: result.diagnostics.page.media.images,
      fontsLoaded: result.diagnostics.page.fonts.loaded,
      math: result.diagnostics.page.math,
      settle: result.diagnostics.page.settle,
      network: { requests: result.diagnostics.page.network.requests, blocked: result.diagnostics.page.network.blocked.length, bytes: result.diagnostics.page.network.responseBytes },
      overflow: result.diagnostics.page.horizontalOverflow.length,
      clipped: result.diagnostics.page.clipped.length,
      sticky: result.diagnostics.page.fixedOrSticky.length,
    },
    warnings: result.warnings,
  }));
  await writeFile(join(OUT, "corpus.json"), JSON.stringify(index, null, 2)).catch(() => undefined);
  await closeBrowser();
  await server?.close();
});

describe("fixture corpus", () => {
  it("converts an ordinary article with selectable text, embedded fonts and links", async () => {
    const result = await convert("article", fixturePath("article.html"));
    await save("article", result);
    const pdf = result.diagnostics.pdf!;
    expect(pdf.pageCount).toBeGreaterThanOrEqual(3);
    expect(pdf.totalTextChars).toBeGreaterThan(3000);
    expect(pdf.fonts.length).toBeGreaterThan(0);
    expect(pdf.fonts.every((font) => font.name.length > 3)).toBe(true);
    expect(pdf.totalLinks).toBeGreaterThanOrEqual(8);
    expect(pdf.pages.some((page) => page.externalLinks.some((url) => url.includes("example.org")))).toBe(true);
    expect(pdf.pages.some((page) => page.internalLinkCount > 0)).toBe(true);
    expect(pdf.outline.length).toBeGreaterThanOrEqual(3);
    expect(result.title).toContain("Local-first Reading Library");
    expect(codes(result)).not.toContain("HORIZONTAL_OVERFLOW");
    expect(codes(result)).not.toContain("CLIPPED_CONTENT");
    expect(codes(result)).not.toContain("IMAGE_FAILED");
    expect(codes(result)).not.toContain("TEXT_LOSS");
    expect(result.diagnostics.page.images.every((img) => img.complete && img.naturalWidth > 1)).toBe(true);
    expect(result.settings.page.preset).toBe("rm-2");
    expect(result.settings.marginMm.topMm).toBe(10);
  });

  it("preserves an academic two-column paper with figures, a table and MathML", async () => {
    const result = await convert("paper", fixturePath("paper-figures.html"), { page: "a4", marginMm: 15 });
    await save("paper", result);
    const pdf = result.diagnostics.pdf!;
    const text = pdf.pages.map((page) => page.textChars).reduce((a, b) => a + b, 0);
    expect(text).toBeGreaterThan(3000);
    expect(pdf.pageCount).toBeGreaterThanOrEqual(3);
    expect(result.diagnostics.page.images.some((img) => img.src.includes("figure-raster.png"))).toBe(true);
    expect(result.diagnostics.page.math.mathml).toBeGreaterThan(0);
    expect(result.diagnostics.page.math.mathmlCollapsed).toBe(0);
    expect(pdf.pages.some((page) => page.imageCount > 0)).toBe(true);
    expect(codes(result)).not.toContain("HORIZONTAL_OVERFLOW");
    expect(result.settings.page.preset).toBe("a4");
  });

  it("keeps highlighted code blocks, and reports a clipped nowrap line instead of shrinking it", async () => {
    const result = await convert("code", fixturePath("code-syntax.html"));
    await save("code", result);
    const pdf = result.diagnostics.pdf!;
    const allText = await extractText(result);
    expect(allText).toContain("ItemState");
    expect(allText).toContain("on-device");
    expect(pdf.pageCount).toBeGreaterThanOrEqual(2);
    expect(result.diagnostics.page.clipped.length).toBeGreaterThan(0);
    expect(codes(result)).toContain("CLIPPED_CONTENT");
    expect(codes(result)).toContain("TEXT_LOSS");
    expect(pdf.fonts.some((font) => /menlo|mono|consolas|courier/i.test(font.name))).toBe(true);
  });

  it("typesets KaTeX with its webfonts and keeps the glyphs selectable", async () => {
    const result = await convert("math", `${server.origin}/math-katex.html`, { page: "a4" });
    await save("math", result);
    const allText = await extractText(result);
    expect(result.diagnostics.page.math.katex).toBeGreaterThan(10);
    expect(result.diagnostics.page.math.katexErrors).toHaveLength(0);
    expect(result.diagnostics.page.fonts.loaded).toBeGreaterThan(0);
    expect(result.diagnostics.page.fonts.error).toHaveLength(0);
    expect(codes(result)).not.toContain("MATH_ERROR");
    expect(codes(result)).not.toContain("TEXT_LOSS");
    expect(allText).toContain("softmax");
    expect(/[α-ω∑√∇≤≥]/.test(allText)).toBe(true);
    expect(result.diagnostics.pdf!.fonts.some((font) => /KaTeX|Math/i.test(font.name))).toBe(true);
    expect(codes(result)).not.toContain("HORIZONTAL_OVERFLOW");
  });

  it("reports display math that is wider than the page box instead of shrinking it", async () => {
    const narrow = await convertPdf({ input: `${server.origin}/math-katex.html`, page: "rm-2" });
    expect(codes(narrow)).toContain("HORIZONTAL_OVERFLOW");
    expect(narrow.diagnostics.page.horizontalOverflow[0]?.selector).toContain("katex");
    expect(narrow.warnings.find((warning) => warning.code === "HORIZONTAL_OVERFLOW")?.message).toContain("cut off");
    expect(narrow.diagnostics.pdf!.pageCount).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("scrolls to load lazy images, and proves the scroll is what loaded them", async () => {
    const withScroll = await convert("lazy", fixturePath("lazy-images.html"));
    await save("lazy", withScroll);
    expect(withScroll.diagnostics.page.images.length).toBe(4);
    expect(withScroll.diagnostics.page.images.every((img) => img.complete && img.naturalWidth > 1)).toBe(true);
    expect(codes(withScroll)).not.toContain("IMAGE_FAILED");

    const withoutScroll = await convertPdf({
      input: fixturePath("lazy-images.html"),
      settle: { scrollToLoad: false },
    });
    expect(withoutScroll.diagnostics.page.images.filter((img) => img.reason === "decode-failed").length).toBe(4);
    expect(codes(withoutScroll)).toContain("IMAGE_FAILED");
  });

  it("applies print-only stylesheets: columns, hidden chrome and printed link targets", async () => {
    const result = await convert("two-column", fixturePath("two-column-print.html"), { page: "a4" });
    await save("two-column", result);
    const allText = await extractText(result);
    expect(result.diagnostics.pdf!.pageCount).toBeGreaterThanOrEqual(2);
    expect(allText).not.toContain("Reading Systems Review");
    expect(allText).toContain("example.org/print");
  });

  it("paginates a long document without losing text", async () => {
    const longPath = fixturePath("generated/long-document.html");
    try {
      await readFile(longPath);
    } catch {
      await run(process.execPath, [fixturePath("generate-long.mjs"), longPath]);
    }
    const result = await convert("long", longPath, { page: "rm-paper-pro" });
    await save("long", result);
    const pdf = result.diagnostics.pdf!;
    expect(pdf.pageCount).toBeGreaterThanOrEqual(40);
    expect(pdf.totalTextChars).toBeGreaterThan(40_000);
    expect(result.timings.totalMs).toBeLessThan(30_000);
    expect(pdf.blankPages).toHaveLength(0);
  });

  it("names the defects in a deliberately broken page", async () => {
    const result = await convert("broken", fixturePath("broken.html"));
    await save("broken", result);
    const warningCodes = codes(result);
    for (const expected of ["HORIZONTAL_OVERFLOW", "CLIPPED_CONTENT", "STICKY_HEADER", "IMAGE_FAILED", "IFRAME", "MATH_ERROR"]) {
      expect(warningCodes, `missing ${expected}`).toContain(expected);
    }
  });

  it("waits for JS-appended content and a delayed image over HTTP", async () => {
    const result = await convert("dynamic", `${server.origin}/dynamic`);
    await save("dynamic", result);
    const allText = await extractText(result);
    expect(allText).toContain("This paragraph does not exist");
    expect(allText).toContain("enhanced");
    expect(result.diagnostics.page.images.every((img) => img.complete && img.naturalWidth > 1)).toBe(true);
    expect(result.timings.totalMs).toBeLessThan(15_000);
    expect(result.source.httpStatus).toBe(200);
  });

  it("follows a redirect and records the final URL", async () => {
    const result = await convert("redirect", `${server.origin}/redirect`);
    expect(result.source.finalUrl).toMatch(/article\.html$/);
  });

  it("fails a 500 by default but can print it on request", async () => {
    await expect(convertPdf({ input: `${server.origin}/status/500` })).rejects.toMatchObject({ code: "HTTP_ERROR" });
    const printed = await convertPdf({ input: `${server.origin}/status/500`, allowHttpErrors: true });
    expect(printed.diagnostics.pdf!.pageCount).toBe(1);
  });

  it("enforces the deadline against a server that never answers", async () => {
    const started = Date.now();
    const error = await convertPdf({ input: `${server.origin}/hang`, timeouts: { totalMs: 2000 } }).catch((caught) => caught);
    expect(error).toBeInstanceOf(ConversionError);
    expect((error as ConversionError).code).toBe("TIMEOUT");
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 30_000);

  it("blocks a private cross-host request that the page did not come from", async () => {
    const result = await convert("mixed-host", `${server.origin}/mixed-host`);
    expect(codes(result)).toContain("REQUEST_BLOCKED");
    expect(["not-loaded", "decode-failed"]).toContain(result.diagnostics.page.images[0]?.reason);
  });

  it("keeps credentials out of the reported source URL", async () => {
    const result = await convertPdf({ input: `http://reader:pa55w0rd@127.0.0.1:${server.port}/article.html` });
    expect(result.source.requested).not.toContain("pa55w0rd");
    expect(result.source.requested).not.toContain("reader:");
    expect(JSON.stringify(result.diagnostics.page).includes("pa55w0rd")).toBe(false);
  });

  it("converts inline HTML and applies explicit metadata", async () => {
    const result = await convertPdf({
      input: { kind: "html", html: "<!doctype html><h1>Inline document</h1><p>Hello from a string.</p>" },
      metadata: { title: "Inline Title", author: "Probe", subject: "unit", keywords: ["inline"] },
    });
    expect(result.diagnostics.pdf!.pageCount).toBe(1);
    expect(result.diagnostics.pdf!.title).toBe("Inline Title");
    expect((await extractText(result)).trim()).toBeTruthy();
  });

  it("reader mode is opt-in and measurably different from faithful output", async () => {
    const faithful = await convertPdf({ input: fixturePath("article.html") });
    const reader = await convertPdf({ input: fixturePath("article.html"), readerMode: true });
    const squash = (text: string) => text.replace(/\s+/g, "");
    expect(squash(await extractText(faithful))).toContain("MARGINNOTES");
    expect(squash(await extractText(reader))).not.toContain("MARGINNOTES");
    expect(reader.diagnostics.pdf!.pageCount).toBeLessThanOrEqual(faithful.diagnostics.pdf!.pageCount);
  }, 30_000);

  it("is deterministic in text, page count, links and rendered pixels across runs", async () => {
    const first = await convertPdf({ input: fixturePath("article.html") });
    const second = await convertPdf({ input: fixturePath("article.html") });
    await mkdir(join(OUT, "determinism"), { recursive: true });
    await writeFile(join(OUT, "determinism", "a.pdf"), first.pdf);
    await writeFile(join(OUT, "determinism", "b.pdf"), second.pdf);
    expect(second.diagnostics.pdf!.pageCount).toBe(first.diagnostics.pdf!.pageCount);
    expect(second.diagnostics.pdf!.totalTextChars).toBe(first.diagnostics.pdf!.totalTextChars);
    expect(second.diagnostics.pdf!.totalLinks).toBe(first.diagnostics.pdf!.totalLinks);
    expect(second.diagnostics.page.headings).toEqual(first.diagnostics.page.headings);
    const { stdout } = await run(PYTHON, [
      join(process.cwd(), "tools", "compare_renders.py"),
      join(OUT, "determinism", "a.pdf"),
      join(OUT, "determinism", "b.pdf"),
    ]);
    const comparison = JSON.parse(stdout) as { pixelIdentical: boolean; differingPages: number[] };
    expect(comparison.pixelIdentical, `renders differ on pages ${comparison.differingPages.join(", ")}`).toBe(true);
    // Byte equality is not promised (Chromium stamps /CreationDate and /ID); record what happened.
    await writeFile(
      join(OUT, "determinism.json"),
      JSON.stringify(
        {
          byteIdentical: first.source.sha256 === second.source.sha256,
          firstSha: first.source.sha256,
          secondSha: second.source.sha256,
          pages: first.diagnostics.pdf!.pageCount,
          pixelIdentical: comparison.pixelIdentical,
        },
        null,
        2,
      ),
    );
  }, 30_000);
});

describe("rasterized output (PDFium)", () => {
  it("renders every corpus PDF without blank or clipped pages", async () => {
    const reportPath = join(OUT, "renders.json");
    const { stdout } = await run(PYTHON, [
      join(process.cwd(), "tools", "verify_renders.py"),
      "--pdf-dir", OUT,
      "--renders-dir", RENDERS,
      "--report", reportPath,
    ]);
    expect(stdout).toContain("pages");
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      documents: {
        name: string;
        pageCount: number;
        pages: {
          page: number;
          inkRatio: number;
          blank: boolean;
          multiColumn: boolean;
          contentEdgeRowRatio: number;
          marginSpillPixels: Record<string, number>;
        }[];
        blankPages: number[];
        contactSheet: string;
        comparison?: { rowProfileCorrelation: number; beforeAfter: string; beforeSize: number[] };
        error?: string;
      }[];
    };
    expect(report.documents.length).toBeGreaterThanOrEqual(9);

    for (const doc of report.documents) {
      expect(doc.error, `${doc.name} render error`).toBeUndefined();
      const expected = results[doc.name]?.diagnostics.pdf?.pageCount;
      if (expected) expect(doc.pageCount, `${doc.name} page count`).toBe(expected);
      const nonBlank = doc.pages.filter((page) => !page.blank);
      expect(nonBlank.length, `${doc.name} has content`).toBeGreaterThan(0);
      expect(doc.blankPages, `${doc.name} blank pages`).toEqual([]);
      for (const page of nonBlank) {
        expect(page.inkRatio, `${doc.name} page ${page.page} ink`).toBeGreaterThan(0.002);
        const spill = Object.values(page.marginSpillPixels).reduce((a, b) => a + b, 0);
        expect(spill, `${doc.name} page ${page.page} spills into the margin`).toBeLessThan(400);
      }
      expect(doc.contactSheet).toContain("-contact.png");
      if (results[doc.name]) {
        expect(doc.comparison, `${doc.name} before/after`).toBeDefined();
        expect(doc.comparison!.beforeAfter).toContain("-before-after.png");
      }
    }

    const twoColumn = report.documents.find((doc) => doc.name === "two-column")!;
    expect(twoColumn.pageCount).toBeGreaterThanOrEqual(2);
    expect(twoColumn.pages[0]?.multiColumn).toBe(true);

    const article = report.documents.find((doc) => doc.name === "article")!;
    expect(article.pages.every((page) => !page.multiColumn)).toBe(true);

    const broken = report.documents.find((doc) => doc.name === "broken")!;
    expect(broken.pages.some((page) => page.contentEdgeRowRatio > 0.05)).toBe(true);

    await writeFile(join(OUT, "timings.json"), JSON.stringify(timings, null, 2));
  }, 180_000);
});

async function extractText(result: ConversionResult): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(result.pdf), verbosity: 0, isEvalSupported: false }).promise;
  let text = "";
  for (let index = 1; index <= doc.numPages; index++) {
    const page = await doc.getPage(index);
    const content = await page.getTextContent();
    text += `${content.items.map((item: { str?: string }) => item.str ?? "").join(" ")}\n`;
  }
  await doc.destroy();
  return text;
}
