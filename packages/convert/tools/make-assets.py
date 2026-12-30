#!/usr/bin/env python3
"""Generates the small PNG fixtures (deterministic, no external assets).

Usage: python3 tools/make-assets.py
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).resolve().parent.parent / "fixtures" / "assets"
OUT.mkdir(parents=True, exist_ok=True)


def font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in (
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/Library/Fonts/Arial.ttf",
    ):
        if Path(candidate).exists():
            try:
                return ImageFont.truetype(candidate, size)
            except OSError:
                continue
    return ImageFont.load_default()


def diagram() -> None:
    w, h = 900, 470
    img = Image.new("RGB", (w, h), "#ffffff")
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, w - 1, h - 1], outline="#d8dde5")
    d.rectangle([0, 0, w - 1, 48], fill="#14181f")
    d.text((22, 12), "conversion pipeline — bounded stages", fill="#f4f1e8", font=font(23))
    stages = [
        ("load", "DOMContentLoaded + fonts.ready", "#3d5a80"),
        ("settle", "images / DOM / network quiet", "#547aa5"),
        ("diagnose", "overflow, clips, sticky, math", "#7d8fa3"),
        ("print", "print media, fixed page box", "#2f4550"),
        ("verify", "PDF.js + raster checks", "#98a8bd"),
    ]
    y = 66
    for i, (name, detail, color) in enumerate(stages):
        box_h = 62
        d.rounded_rectangle([30, y, 360, y + box_h], radius=7, fill="#f6f5f1", outline="#c9cfd8")
        d.rectangle([30, y, 37, y + box_h], fill=color)
        d.text((50, y + 9), name, fill="#14181f", font=font(22))
        d.text((50, y + 36), detail, fill="#5a6472", font=font(14))
        if i < len(stages) - 1:
            d.line([195, y + box_h, 195, y + box_h + 18], fill="#8a94a3", width=3)
            d.polygon([(195, y + box_h + 23), (190, y + box_h + 17), (200, y + box_h + 17)], fill="#8a94a3")
        y += box_h + 18
    # right-hand annotations
    notes = [(110, "every stage has a named"), (140, "success condition…"), (180, "…and a deadline that ends it")]
    for i, (yy, text) in enumerate(notes):
        d.line([370, yy, 430, yy], fill="#c9cfd8", width=2)
        d.text((440, yy - 9), text, fill="#5a6472", font=font(15))

    grid_x0 = 620
    for i in range(5):
        x = grid_x0 + i * 50
        d.rectangle([x, 100, x + 34, 330], outline="#e2e6ec")
        d.rectangle([x, 100, x + 34, 100 + 40 + i * 38], fill="#eef1f5")
    d.text((grid_x0, 344), "stage budget per page", fill="#8a94a3", font=font(13))
    img.save(OUT / "figure-layout.png", optimize=True)


def page_sample() -> None:
    w, h = 1400, 560
    img = Image.new("RGB", (w, h), "#ffffff")
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, w - 1, h - 1], outline="#cfd5de")
    # two page faces
    for page_index, x0 in enumerate((40, 740)):
        d.rectangle([x0, 30, x0 + 620, 530], fill="#fdfcf9", outline="#d8dde5")
        d.text((x0 + 24, 52), "4 · Reading the page", fill="#14181f", font=font(26))
        y = 100
        for line in range(11):
            width = 560 if line % 7 else 380
            d.line([x0 + 28, y, x0 + 28 + width, y], fill="#c7ccd4", width=3)
            y += 18
            if line == 4:
                d.rectangle([x0 + 28, y, x0 + 588, y + 120], fill="#eef1f5", outline="#cfd5de")
                d.line([x0 + 140, y + 40, x0 + 476, y + 40], fill="#8fa0b5", width=4)
                d.line([x0 + 190, y + 70, x0 + 426, y + 70], fill="#aab6c5", width=4)
                d.text((x0 + 220, y + 88), "figure 2 · 144 dpi raster", fill="#6b7787", font=font(14))
                y += 134
        d.text((x0 + 28, 500), f"page {page_index + 1} of 2", fill="#8a94a3", font=font(15))
    d.text((40, 8), "sample spread — rm-2 page box, 10 mm margins", fill="#5a6472", font=font(15))
    img.save(OUT / "figure-raster.png", optimize=True)


def photo() -> None:
    w, h = 800, 500
    img = Image.new("RGB", (w, h), "#ffffff")
    px = img.load()
    for y in range(h):
        for x in range(w):
            r = int(240 - 90 * (y / h))
            g = int(236 - 60 * (y / h) + 20 * (x / w))
            b = int(226 - 40 * (x / w))
            px[x, y] = (max(0, r), max(0, g), max(0, b))
    d = ImageDraw.Draw(img)
    for i in range(7):
        d.arc([60 + i * 90, 180 + (i % 3) * 30, 360 + i * 90, 460 + (i % 3) * 30], 200, 340, fill="#8a2b2b", width=3)
    d.text((30, 24), "lazy-loaded figure", fill="#3d3a34", font=font(24))
    img.save(OUT / "photo-lazy.png", optimize=True)


if __name__ == "__main__":
    diagram()
    page_sample()
    photo()
    for path in sorted(OUT.glob("*.png")):
        print(f"{path.name}: {path.stat().st_size} bytes")
