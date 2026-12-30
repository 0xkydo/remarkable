#!/usr/bin/env python3
"""Renders two PDFs with PDFium and reports whether their pages are pixel-identical.

Usage: python3 tools/compare_renders.py a.pdf b.pdf [--dpi 100]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys

import pypdfium2 as pdfium


def page_hashes(path: str, dpi: int) -> list[str]:
    document = pdfium.PdfDocument(path)
    hashes = []
    for index in range(len(document)):
        bitmap = document[index].render(scale=dpi / 72)
        image = bitmap.to_pil().convert("L")
        hashes.append(hashlib.sha256(image.tobytes()).hexdigest())
    return hashes


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("a")
    parser.add_argument("b")
    parser.add_argument("--dpi", type=int, default=100)
    args = parser.parse_args()
    a = page_hashes(args.a, args.dpi)
    b = page_hashes(args.b, args.dpi)
    identical = a == b
    print(
        json.dumps(
            {
                "a": args.a,
                "b": args.b,
                "dpi": args.dpi,
                "pagesA": len(a),
                "pagesB": len(b),
                "pixelIdentical": identical,
                "differingPages": [index + 1 for index, (x, y) in enumerate(zip(a, b)) if x != y],
            },
            indent=2,
        )
    )
    return 0 if identical else 1


if __name__ == "__main__":
    sys.exit(main())
