/**
 * Page count from PDF bytes, without a renderer.
 *
 * The reader is used for files this app creates and for local PDFs whose cloud
 * .content has no page count. It counts /Type /Page objects and falls back to
 * /Count on the page tree, which is good enough for a list column; the reader
 * itself always reports the true count from PDF.js.
 */
export function countPdfPages(bytes: Uint8Array): number {
  const text = Buffer.from(bytes).toString("latin1");
  if (!text.startsWith("%PDF")) return 0;
  const pageMatches = text.match(/\/Type\s*\/Page(?![s\w])/g);
  if (pageMatches && pageMatches.length > 0) return pageMatches.length;
  const counts = [...text.matchAll(/\/Count\s+(\d+)/g)].map((match) => Number(match[1]));
  if (counts.length > 0) return Math.max(...counts);
  return 0;
}

export interface PdfPageText {
  heading?: string;
  lines: string[];
}

const escapePdfText = (value: string): string => value.replace(/[\\()]/g, (char) => `\\${char}`);

/**
 * Minimal valid PDF writer used for fixtures, the sample library, and the
 * trivial HTML converter. Text-only, Helvetica, US Letter; the output is a real
 * PDF that PDF.js renders.
 */
export function buildTextPdf(options: { title: string; pages: readonly PdfPageText[] }): Uint8Array {
  const pageWidth = 612;
  const pageHeight = 792;
  const marginX = 64;
  const bodySize = 11;
  const lineHeight = 16;
  const maxChars = 88;

  const wrap = (line: string): string[] => {
    const words = line.split(/\s+/).filter((word) => word.length > 0);
    const out: string[] = [];
    let current = "";
    for (const word of words) {
      if (current.length === 0) current = word;
      else if (`${current} ${word}`.length <= maxChars) current = `${current} ${word}`;
      else {
        out.push(current);
        current = word;
      }
    }
    if (current.length > 0) out.push(current);
    return out.length > 0 ? out : [""];
  };

  const objects: string[] = [];
  const pageObjectNumbers: number[] = [];
  const pageContentNumbers: number[] = [];

  // 1 catalog, 2 pages, 3 font, then page/content pairs
  let nextNumber = 4;
  for (const page of options.pages) {
    pageObjectNumbers.push(nextNumber++);
    pageContentNumbers.push(nextNumber++);
  }

  const kids = pageObjectNumbers.map((number) => `${number} 0 R`).join(" ");
  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pageObjectNumbers.length} >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`;

  options.pages.forEach((page, index) => {
    const pageNumber = pageObjectNumbers[index]!;
    const contentNumber = pageContentNumbers[index]!;
    const commands: string[] = ["BT"];
    let y = pageHeight - 96;
    if (page.heading !== undefined && page.heading !== "") {
      commands.push("/F1 17 Tf", `1 0 0 1 ${marginX} ${y} Tm`, `(${escapePdfText(page.heading)}) Tj`);
      y -= 30;
    }
    commands.push(`/F1 ${bodySize} Tf`);
    for (const rawLine of page.lines) {
      for (const line of wrap(rawLine)) {
        if (y < 64) break;
        commands.push(`1 0 0 1 ${marginX} ${y} Tm`, `(${escapePdfText(line)}) Tj`);
        y -= lineHeight;
      }
      y -= lineHeight * 0.6;
    }
    commands.push("ET");
    const stream = commands.join("\n");
    objects[pageNumber] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNumber} 0 R >>`;
    objects[contentNumber] = `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`;
  });

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let number = 1; number < objects.length; number++) {
    const body = objects[number];
    if (body === undefined) continue;
    offsets[number] = Buffer.byteLength(out, "latin1");
    out += `${number} 0 obj\n${body}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, "latin1");
  const maxNumber = objects.length - 1;
  out += `xref\n0 ${maxNumber + 1}\n`;
  out += "0000000000 65535 f \n";
  for (let number = 1; number <= maxNumber; number++) {
    const offset = offsets[number] ?? 0;
    out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${maxNumber + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}
