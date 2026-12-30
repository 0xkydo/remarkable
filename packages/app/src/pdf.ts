import * as pdfjs from "pdfjs-dist";
import workerSource from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerSource;

export interface RenderedPage {
  index: number;
  url: string;
}

export interface RenderOptions {
  /** stop after this many pages (the reader renders all of them) */
  maxPages?: number;
  /** CSS pixel width each page is scaled to */
  targetWidth: number;
  onPage?: (page: RenderedPage, total: number) => void;
  signal?: { cancelled: boolean };
}

export interface PdfSummary {
  title: string | null;
  pageCount: number;
}

/** Render PDF bytes to page images with PDF.js, one page at a time. */
export async function renderPdfPages(data: Uint8Array, options: RenderOptions): Promise<PdfSummary> {
  const pdfDoc = await pdfjs.getDocument({ data }).promise;
  const total = pdfDoc.numPages;
  const limit = Math.min(total, options.maxPages ?? total);
  const scale = options.targetWidth / 612;
  try {
    const metadata = await pdfDoc.getMetadata().catch(() => undefined);
    const title = typeof metadata?.info === "object" && metadata.info !== null && "Title" in metadata.info ? String((metadata.info as { Title?: unknown }).Title ?? "") : null;
    for (let pageNumber = 1; pageNumber <= limit; pageNumber++) {
      if (options.signal?.cancelled) break;
      const page = await pdfDoc.getPage(pageNumber);
      const viewport = page.getViewport({ scale: scale * (window.devicePixelRatio || 1) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const context = canvas.getContext("2d");
      if (context === null) break;
      await page.render({ canvas, canvasContext: context, viewport }).promise;
      if (options.signal?.cancelled) break;
      options.onPage?.({ index: pageNumber, url: canvas.toDataURL("image/jpeg", 0.86) }, total);
    }
    return { title: title === "" ? null : title, pageCount: total };
  } finally {
    await (pdfDoc as unknown as { destroy?: () => Promise<void> }).destroy?.();
  }
}
