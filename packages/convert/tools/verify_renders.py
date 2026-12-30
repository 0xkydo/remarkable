#!/usr/bin/env python3
"""Independent PDF verification: rasterize with PDFium, measure, contact sheets.

PDF.js (in the TypeScript tests) checks text, fonts, links and geometry.
PDFium (here) checks what a page actually looks like: ink coverage, blank
pages, content spilling into the page margin, column structure, and a
before/after comparison against the Chromium screenshot taken before printing.

Usage:
  python3 tools/verify_renders.py --pdf-dir out --renders-dir out/renders \
      --report out/renders.json [--margin-mm 10]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pypdfium2 as pdfium
from PIL import Image, ImageDraw, ImageFont

DPI = 120
INK_THRESHOLD = 200
MM_PER_INCH = 25.4


def load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in (
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ):
        if Path(candidate).exists():
            try:
                return ImageFont.truetype(candidate, size)
            except OSError:
                continue
    return ImageFont.load_default()


def longest_run(mask: np.ndarray) -> int:
    best = 0
    current = 0
    for value in mask:
        if value:
            current += 1
            best = max(best, current)
        else:
            current = 0
    return best


def render_pdf(path: Path, margin_mm: float) -> tuple[list[Image.Image], list[dict]]:
    document = pdfium.PdfDocument(str(path))
    pages: list[Image.Image] = []
    metrics: list[dict] = []
    for index in range(len(document)):
        page = document[index]
        bitmap = page.render(scale=DPI / 72)
        gray = bitmap.to_pil().convert("L")
        pages.append(gray)
        ink = np.asarray(gray)
        ink_mask = ink < INK_THRESHOLD
        height, width = ink_mask.shape
        margin_px = int(round(margin_mm / MM_PER_INCH * DPI))
        content_left = margin_px
        content_right = width - margin_px

        ink_fraction = float(ink_mask.mean())
        columns = ink_mask.sum(axis=0)
        rows = ink_mask.sum(axis=1)

        # Multi-column: a near-empty vertical band around the page centre. A
        # column rule draws a faint 0.5 pt line, so "near-empty" allows a few
        # dark pixels per column rather than none.
        near_empty_columns = columns < max(3, int(height * 0.02))
        band = near_empty_columns[int(width * 0.4) : int(width * 0.62)]
        gutter = longest_run(band)

        # Content that spilled into the page margin (outside the content box).
        left_margin_ink = int(ink_mask[:, : max(0, margin_px - 3)].sum())
        right_margin_ink = int(ink_mask[:, min(width, content_right + 3) :].sum())
        top_margin_ink = int(ink_mask[: max(0, margin_px - 3), :].sum())
        bottom_margin_ink = int(ink_mask[min(height, height - margin_px + 3) :, :].sum())

        # Rows whose ink reaches the content edge: for justified text that is
        # normal, for clipped overflow it is continuous over a tall block.
        edge_band = ink_mask[:, max(0, content_right - 3) : content_right]
        edge_rows = int((edge_band.sum(axis=1) > 0).sum())
        text_rows = int((rows > 0).sum()) or 1

        bbox = None
        ys, xs = np.nonzero(ink_mask)
        if xs.size:
            bbox = {
                "left": int(xs.min()),
                "right": int(xs.max()),
                "top": int(ys.min()),
                "bottom": int(ys.max()),
            }

        metrics.append(
            {
                "page": index + 1,
                "widthPx": width,
                "heightPx": height,
                "contentBoxPx": {"left": content_left, "right": content_right, "marginPx": margin_px},
                "inkRatio": round(ink_fraction, 5),
                "blank": bool(ink_fraction < 0.0004),
                "bbox": bbox,
                "marginSpillPixels": {
                    "left": left_margin_ink,
                    "right": right_margin_ink,
                    "top": top_margin_ink,
                    "bottom": bottom_margin_ink,
                },
                "contentEdgeRows": edge_rows,
                "contentEdgeRowRatio": round(edge_rows / text_rows, 3),
                "gutterPx": gutter,
                "multiColumn": bool(gutter > max(18, width * 0.02)),
            }
        )
    return pages, metrics


def contact_sheet(name: str, pages: list[Image.Image], out_dir: Path, limit: int = 6) -> Path:
    if not pages:
        raise ValueError("no pages")
    step = max(1, len(pages) // limit)
    picks = list(range(0, len(pages), step))[:limit]
    width = 440
    thumbs = []
    for index in picks:
        page = pages[index]
        scale = width / page.width
        thumbs.append((index + 1, page.resize((width, max(1, int(page.height * scale))), Image.LANCZOS)))
    cols = 3
    rows = (len(thumbs) + cols - 1) // cols
    cell_h = max(thumb.height for _, thumb in thumbs) + 34
    sheet = Image.new("RGB", (cols * (width + 18) + 18, rows * cell_h + 18), "#e9e7e1")
    draw = ImageDraw.Draw(sheet)
    label = load_font(15)
    for position, (page_number, thumb) in enumerate(thumbs):
        col = position % cols
        row = position // cols
        x = 18 + col * (width + 18)
        y = 18 + row * cell_h
        sheet.paste(thumb.convert("RGB"), (x, y + 26))
        draw.text((x, y + 4), f"{name} · page {page_number} of {len(pages)}", fill="#3d3a34", font=label)
    path = out_dir / f"{name}-contact.png"
    sheet.save(path, optimize=True)
    return path


def before_after(name: str, page: Image.Image, out_dir: Path) -> dict | None:
    before_path = out_dir / f"{name}-before.png"
    if not before_path.exists():
        return None
    before = Image.open(before_path).convert("L")
    height = 900
    before_scaled = before.resize((max(1, int(before.width * height / before.height)), height), Image.LANCZOS)
    page_scaled = page.resize((max(1, int(page.width * height / page.height)), height), Image.LANCZOS)
    gutter = 16
    width = before_scaled.width + page_scaled.width + gutter * 3
    composite = Image.new("RGB", (width, height + 44), "#e9e7e1")
    composite.paste(before_scaled.convert("RGB"), (gutter, 40))
    composite.paste(page_scaled.convert("RGB"), (gutter * 2 + before_scaled.width, 40))
    draw = ImageDraw.Draw(composite)
    draw.text(
        (gutter, 12),
        f"{name} · Chromium pre-print viewport (left) vs PDF page 1 at {DPI} dpi (right)",
        fill="#3d3a34",
        font=load_font(16),
    )
    path = out_dir / f"{name}-before-after.png"
    composite.save(path, optimize=True)

    def profile(image: Image.Image) -> np.ndarray:
        return (np.asarray(image.resize((200, 800), Image.LANCZOS)) < INK_THRESHOLD).mean(axis=1)

    a = profile(before_scaled)
    b = profile(page_scaled)
    correlation = 0.0 if a.std() == 0 or b.std() == 0 else float(np.corrcoef(a, b)[0, 1])
    return {
        "beforeAfter": str(path),
        "rowProfileCorrelation": round(correlation, 3),
        "beforeSize": [before.width, before.height],
        "pdfPageSize": [page.width, page.height],
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pdf-dir", required=True)
    parser.add_argument("--renders-dir", required=True)
    parser.add_argument("--report", required=True)
    parser.add_argument("--margin-mm", type=float, default=10.0)
    args = parser.parse_args()

    pdf_dir = Path(args.pdf_dir).resolve()
    out_dir = Path(args.renders_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    report: dict = {"dpi": DPI, "marginMm": args.margin_mm, "documents": []}

    for pdf_path in sorted(pdf_dir.glob("*.pdf")):
        name = pdf_path.stem
        try:
            pages, metrics = render_pdf(pdf_path, args.margin_mm)
        except Exception as error:  # noqa: BLE001 - report, do not crash the run
            report["documents"].append({"name": name, "pdf": str(pdf_path), "error": str(error)})
            continue
        sheet = contact_sheet(name, pages, out_dir)
        comparison = before_after(name, pages[0], out_dir) if pages else None
        page_dir = out_dir / name
        page_dir.mkdir(exist_ok=True)
        for index, page in enumerate(pages):
            if index < 3 or index == len(pages) - 1:
                page.convert("RGB").save(page_dir / f"page-{index + 1}.png", optimize=True)
        report["documents"].append(
            {
                "name": name,
                "pdf": str(pdf_path),
                "pdfBytes": pdf_path.stat().st_size,
                "pageCount": len(pages),
                "pages": metrics,
                "blankPages": [m["page"] for m in metrics if m["blank"]],
                "contactSheet": str(sheet),
                **({"comparison": comparison} if comparison else {}),
            }
        )

    Path(args.report).write_text(json.dumps(report, indent=2))
    summary = [
        {
            "name": doc["name"],
            "pages": doc.get("pageCount"),
            "blank": doc.get("blankPages"),
            "minInk": round(min((p["inkRatio"] for p in doc.get("pages", [])), default=0), 4),
            "spill": sum(sum(p["marginSpillPixels"].values()) for p in doc.get("pages", [])),
            "columns": sum(1 for p in doc.get("pages", []) if p["multiColumn"]),
            "corr": (doc.get("comparison") or {}).get("rowProfileCorrelation"),
            "error": doc.get("error"),
        }
        for doc in report["documents"]
    ]
    print(json.dumps(summary, indent=2))
    return 0 if all(not doc.get("error") for doc in report["documents"]) else 1


if __name__ == "__main__":
    sys.exit(main())
