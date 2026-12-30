# Provenance

This package is the HTML→PDF converter probe from the REMARKABLE conversion thread (Mac Studio 2,
2026-12-30), vendored into the monorepo unchanged except for packaging and the adapter added by the app
thread.

- original delivery: `~/.capy/artifacts/captain-remarkable/handoffs/html-conversion/` (328 KB)
- licence: MIT, see [LICENSE](LICENSE)
- tests and fixtures: carried over as delivered; `tests/corpus.test.ts` is kept out of `pnpm test`
  (browser + raster tooling, ~40 s) and runs via `pnpm --filter @remarkable/convert test:corpus`
- adapter to the engine's `HtmlConverter` contract: `@remarkable/engine`'s `converter/playwright.ts`,
  which adds the bounded queue, the default `rm-2` preset, warning policy and provenance persistence

Verification tooling (`tools/*.py`) is test-only Python (pypdfium2/Pillow/numpy). It is never a
production dependency: the app and engine only need Node, Playwright's Chromium, and pdf-lib/pdfjs-dist.
