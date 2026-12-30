import { readFileSync } from "node:fs";
import { buildTextPdf, type PdfPageText } from "@remarkable/protocol";
import { EngineError } from "../errors.js";
import type { ConversionProvenance, ConversionResult, ConversionWarning, ConverterInput, ConverterOptions, HtmlConverter } from "./types.js";

const decodeEntities = (value: string): string =>
  value
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");

/**
 * Fixture-grade HTML to PDF: strip markup, keep block structure, paginate by
 * line budget. Every engine test uses this one because it is deterministic and
 * needs no browser; the Playwright converter is the production path.
 */
export class TrivialHtmlConverter implements HtmlConverter {
  readonly name = "trivial-html@1";

  async convert(input: ConverterInput, options: ConverterOptions = {}): Promise<ConversionResult> {
    const startedAt = Date.now();
    const html = await this.#load(input);
    const title = options.title ?? extractTitle(html) ?? "Untitled page";
    const blocks = htmlToBlocks(html);
    const pages: PdfPageText[] = [];
    let current: string[] = [];
    let heading = title;
    for (const block of blocks) {
      if (current.length > 0 && current.length % 40 === 0) {
        pages.push({ heading, lines: current });
        current = [];
        heading = `${title} (continued)`;
      }
      current.push(block);
    }
    if (current.length > 0) pages.push({ heading, lines: current });
    if (pages.length === 0) pages.push({ heading: title, lines: ["(empty page)"] });
    const pdf = buildTextPdf({ title, pages });
    const warnings: ConversionWarning[] = blocks.length === 0 ? [{ code: "LOW_TEXT", severity: "warn", message: "the page had no readable text" }] : [];
    const finishedAt = Date.now();
    const source = input.kind === "url" ? input.url : input.kind === "file" ? input.path : (input.sourceUrl ?? "inline-html");
    const provenance: ConversionProvenance = {
      converter: this.name,
      input: input.kind,
      source,
      finalUrl: source,
      sourceBytes: html.length,
      sourceSha256: "",
      title,
      settings: {
        page: { preset: options.page ?? "rm-2", widthMm: 0, heightMm: 0, widthCssPx: 0, heightCssPx: 0 },
        marginMm: { topMm: 0, rightMm: 0, bottomMm: 0, leftMm: 0 },
        viewportCss: { width: 0, height: 0 },
        scale: 1,
        readerMode: options.readerMode ?? false,
        outline: false,
        tagged: false,
        network: "trivial",
      },
      warnings,
      timings: { totalMs: finishedAt - startedAt },
      pageCount: pages.length,
      startedAt,
      finishedAt,
    };
    return {
      pdf,
      provenance,
      meta: { converter: this.name, source, title, settings: { page: options.page ?? "rm-2", lineBudget: 40 } },
    };
  }

  async #load(input: ConverterInput): Promise<string> {
    if (input.kind === "html") return input.html;
    if (input.kind === "file") return readFileSync(input.path, "utf8");
    try {
      const response = await fetch(input.url, { signal: AbortSignal.timeout(20_000), redirect: "follow" });
      if (!response.ok) throw new EngineError("CONVERTER_FAILED", `fetching ${input.url} returned HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError("CONVERTER_FAILED", `could not fetch ${input.url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
}

function extractTitle(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return match?.[1] === undefined ? undefined : decodeEntities(match[1]).trim();
}

function htmlToBlocks(html: string): string[] {
  const withoutScripts = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");
  const withBreaks = withoutScripts
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|blockquote|pre)>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(withBreaks)
    .replace(/[ \t]+/g, " ")
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
}
