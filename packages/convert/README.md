# html2pdf — deterministic HTML → PDF for paper reading

A small TypeScript module that renders a web page (URL, local file, or inline HTML) into a
print-faithful PDF next to a machine-readable report of what the renderer knows it might have
got wrong. Built for the REMARKABLE reading app, where the PDF is an ordinary file and the
converter is the only heavy step.

Provenance: independent probe on Mac Studio 2, 2026-12-30, against Playwright 1.66.1 /
Chromium 161 / PDF.js 5.7 / PDFium (pypdfium2). Everything here was executed and measured;
the numbers in the parent report come from `npm test` and `tools/verify_renders.py`.

## What it does

1. Opens the document in a controlled Chromium context: fixed page box, fixed locale/timezone,
   reduced motion, service workers off, scripted network policy.
2. Waits on **named** conditions, not `networkidle`: `document.fonts.ready`, image completion
   (with per-image timeout), a scroll pass to trigger lazy/IntersectionObserver content, a DOM
   quiet window, and a network quiet window — all inside a hard deadline.
3. Switches to print media, collects diagnostics on the live document (overflow, clipped boxes,
   sticky chrome, pending/failed images, webfont failures, math errors, iframes, tall blocks).
4. Prints with `page.pdf()` using the resolved page box, margins and scale, with outline
   (bookmarks) enabled.
5. Optionally rewrites metadata (pdf-lib) and reads the result back with PDF.js (page count,
   text, fonts, links, outline, blank pages).
6. Returns `{ pdf, title, source, settings, diagnostics, warnings, timings }`.

The PDF is never rasterized by the module. Text stays selectable, fonts stay embedded, and link
annotations (external and intra-document) are preserved by Chromium's print path.

## Install

```bash
pnpm add playwright pdfjs-dist
pnpm add -D pdf-lib            # optional: only needed for explicit metadata
pnpm exec playwright install chromium
```

`pdfjs-dist` is used by `inspectPdfBytes` (post-print verification). `pdf-lib` is only loaded when
`metadata` is passed; without it you get a `METADATA_UNAVAILABLE` info warning and the document
title still reaches the PDF through `document.title`.

The independent raster checks (tests) need Python 3 with `pypdfium2`, `Pillow`, `numpy`:

```bash
python3 -m venv .venv && .venv/bin/pip install -r tools/requirements.txt
HTML2PDF_PYTHON=.venv/bin/python pnpm test
```

## API

```ts
import { convertPdf, closeBrowser } from "./src/index.js";

const result = await convertPdf({
  input: "https://example.org/paper",           // or { kind: "file", path } / "<html>" / { kind: "html", html, baseUrl }
  page: "rm-2",                                 // rm-2 | rm-paper-pro | a4 | letter | { widthMm, heightMm }
  marginMm: 10,
  metadata: { title: "Paper", author: "A. Author" }, // optional, needs pdf-lib
  timeouts: { totalMs: 30_000 },
  inspect: true,                                // PDF.js verification (default true)
});

await writeFile("paper.pdf", result.pdf);
for (const warning of result.warnings) console.warn(warning.code, warning.message);
await closeBrowser();                           // closes the cached browser
```

CLI (same engine):

```bash
node dist/cli.js https://example.org/paper --out paper.pdf --page rm-2 --json
node dist/cli.js ./article.html --reader --title "Field notes"
cat page.html | node dist/cli.js - --out page.pdf
```

Exit codes: `0` ok, `2` invalid input, `3` timeout, `4` navigation/network, `5` conversion failure.

### Options that matter

| Option | Default | Notes |
| --- | --- | --- |
| `page` | `rm-2` (157.71 × 210.36 mm) | Device-native panel geometry, so CSS px keeps a predictable physical size. `rm-paper-pro`, `a4`, `letter`, or explicit mm. |
| `marginMm` | `10` | Uniform or per side. |
| `viewport` | page content box in CSS px | Derived: 520 × 719 px for rm-2 @ 10 mm. Print layout width and the diagnostic viewport agree, so overflow reports match the PDF. |
| `scale` | `1` | Chromium print scale. |
| `readerMode` | `false` | Opt-in reflow (hides nav/asides, constrains measure, 17 px body). Never silently applied. |
| `outline` / `tagged` | `true` / follows `outline` | Chromium only emits bookmarks when the PDF is also tagged. |
| `network` | `entry-host` | `entry-host` allows private addresses only for the document's own host; `allow`; `deny`. |
| `localFiles` | `auto` | `file:` subresources allowed for file/inline entry documents; blocked for remote pages. |
| `settle` | `{ networkIdleMs: 500, domIdleMs: 400, scrollToLoad: true, maxSettleMs: 8000 }` | Content that appears after the quiet window is out of scope; see limitations. |
| `timeouts` | `{ totalMs: 45000, navigationMs: 30000, ... }` | Per-step budgets clamp to the total. |
| `inspect` | `true` | PDF.js pass; adds page/font/link diagnostics and blank-page detection. |

### Warnings

`HORIZONTAL_OVERFLOW`, `CLIPPED_CONTENT`, `STICKY_HEADER`, `IMAGE_FAILED`, `FONT_FAILED`,
`FONT_PENDING`, `FONT_TIMEOUT`, `MATH_ERROR`, `MATH_COLLAPSED`, `TALL_BLOCK`, `IFRAME`,
`REQUEST_BLOCKED`, `TEXT_LOSS`, `LOW_TEXT`, `NO_SELECTABLE_TEXT`, `BLANK_PAGE`, `SPARSE_PAGE`,
`SETTLE_TIMEOUT`, `SELECTOR_MISSING`, `FUNCTION_TIMEOUT`, `OUTLINE_MISSING`, `METADATA_*`,
`INSPECT_UNAVAILABLE`.

`TEXT_LOSS` compares the character multiset of `body.innerText` with the PDF text layer: it fires
when characters never reach the PDF, not when they are merely clipped on the page (clipping is
`HORIZONTAL_OVERFLOW` / `CLIPPED_CONTENT`, and shows up in the raster renders).

## Corpus

| Fixture | What it proves |
| --- | --- |
| `article.html` | Ordinary long article: sticky site header, drop cap, figure, table, footnotes, external and intra-document links. |
| `paper-figures.html` | A4 two-column paper: spanning figures, table, MathML equations, print-only reference page. |
| `code-syntax.html` | Highlighted code, line numbers, one wrapped and one unwrapped long line (clip + `TEXT_LOSS` expected). |
| `math-katex.html` | KaTeX from a local vendor dir, webfonts, wide display math (clean at A4, `HORIZONTAL_OVERFLOW` at rm-2). |
| `lazy-images.html` | `loading="lazy"` + IntersectionObserver; without the scroll pass four images stay blank. |
| `two-column-print.html` | Screen layout ≠ print layout: columns, hidden masthead/sidebar, `::after` link targets. |
| `broken.html` | Overflow, clipped scroll box, sticky nav, missing image, iframe, unrendered formula, orphan page. |
| `dynamic-page.html` | HTTP + JS-appended contents/appendix and a 700 ms image (settling over the network). |
| `generated/long-document.html` | Deterministic 43-page document from `fixtures/generate-long.mjs` (seed `0x5eed1234`). |

All fixtures and assets are self-authored for this probe (MIT). External URLs inside fixtures point
at `example.org` and are never fetched.

## Validation

```bash
pnpm run typecheck
pnpm test                    # 28 tests: unit + corpus + PDFium raster checks
```

The raster pass (`tools/verify_renders.py`) renders every produced PDF at 120 dpi and records ink
coverage, blank pages, margin spill, content-edge saturation and column gutters, plus contact
sheets (`<name>-contact.png`) and a pre-print/viewport vs page-1 comparison
(`<name>-before-after.png`). `tools/compare_renders.py` hashes the raster of two runs to prove
pixel determinism.

## Known limitations

- **Multi-column fragmentation.** Chromium clips a `break-inside: avoid` block that does not fit a
  column fragment instead of pushing it to the next column. Tables inside multi-column layouts
  should use `break-inside: auto` with a repeated `<thead>` (the paper fixture does).
- **Late content.** Anything that appears after the quiet window (analytics-driven widgets, chat
  bubbles, content behind a 2 s timer) is not waited for. Raise `settle.domIdleMs` /
  `settle.maxSettleMs` or use `waitForSelector`.
- **Iframes** print their first viewport only; frame pagination does not exist.
- **Wide display math** is clipped, not scaled. Convert math-heavy papers at `a4`, or treat the
  `HORIZONTAL_OVERFLOW` warning as a conversion error.
- **Ligature extraction.** PDF text extraction sees `deﬁnition` as `de` + ligature + `nition`; the
  characters are selectable but naive substring search for `definition` misses.
- **Bot protection / paywalls.** Cloudflare challenges, login walls and infinite feeds print
  whatever the unauthenticated browser sees; `LOW_TEXT` is the only signal.
- **Fonts** are whatever the machine has. Missing webfonts fall back silently in Chromium (the PDF
  embeds the fallback); `document.fonts` failures are reported, substitution is not detectable.
- **Determinism** is layout/pixel level, not byte level: Chromium stamps `/CreationDate` and `/ID`,
  so the same input gives identical pages but different bytes.
- **Metadata rewrite** re-serializes the PDF with pdf-lib: outline, tags and links survive
  (verified), size shrinks a few percent, and the original compression is not preserved.

## Integration notes

- One `Browser` per process is cached and reused; each conversion gets its own context. Call
  `closeBrowser()` on shutdown or the process will linger.
- Concurrency: Chromium handles several contexts at once but printing is CPU bound; 2–3 parallel
  conversions per machine is a sensible cap. The module does not create a queue.
- Everything browser-side is injected by Playwright; there is no build step beyond `tsc`, no
  service worker, and no dev server requirement. Fixtures are served over loopback in tests only
  because `@font-face` and lazy loading need a real origin.
- The network policy resolves hostnames before allowing private addresses; DNS results are cached
  per process. Behind a proxy, pass `browser.launchArgs` and set `network: "allow"` deliberately.
- Logs and returned metadata never contain credentials: URLs are reported through `redactUrl`
  (scheme/host/path only, query and fragment dropped, `data:` collapsed).
- Fetching a remote page locally means the target site sees this machine's IP and user agent, and
  the PDF contains the page content. Nothing is uploaded anywhere by this module.
