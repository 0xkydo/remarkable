export interface RawBox {
  selector: string;
  tag: string;
  width: number;
  height: number;
  overflowRight?: number;
  overflowBottom?: number;
  scrollWidth?: number;
  clientWidth?: number;
  position?: string;
  text: string;
}

export interface RawImage {
  src: string;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
  renderedWidth: number;
  renderedHeight: number;
  loading: string | null;
  reason: string;
}

export interface RawFontFace {
  family: string;
  weight: string;
  style: string;
  status: string;
}

export interface RawDiagnostics {
  url: string;
  title: string;
  lang: string;
  charset: string;
  readyState: string;
  documentWidth: number;
  documentScrollWidth: number;
  documentHeight: number;
  bodyTextLength: number;
  bodyText: string;
  headings: { level: number; text: string }[];
  horizontalOverflow: RawBox[];
  clipped: RawBox[];
  fixedOrSticky: RawBox[];
  tallBlocks: RawBox[];
  images: RawImage[];
  imageCount: number;
  svgCount: number;
  canvasCount: number;
  videoCount: number;
  iframeCount: number;
  fonts: RawFontFace[];
  fontStatus: string;
  math: { katex: number; katexErrors: string[]; mathjax: number; mathml: number; mathmlCollapsed: number };
  hiddenNodes: number;
  pageBreaks: { before: number; after: number };
}

export interface DiagnosticsArgs {
  maxSamples: number;
}

/**
 * Runs inside the page and reports what a print engine can get wrong.
 * Self-contained: Playwright serializes this function's source.
 */
export function collectDiagnostics(args: DiagnosticsArgs): RawDiagnostics {
  const maxSamples = args.maxSamples;
  const doc = document;

  const selectorFor = (el: Element): string => {
    const parts: string[] = [];
    let node: Element | null = el;
    for (let depth = 0; node && depth < 4; depth++) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift(`${part}#${node.id}`);
        return parts.join(" > ");
      }
      const classes = (node.getAttribute("class") ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2);
      if (classes.length) part += `.${classes.join(".")}`;
      parts.unshift(part);
      node = node.parentElement;
      if (node === doc.body) break;
    }
    return parts.join(" > ");
  };

  const isVisible = (el: Element, rect: DOMRect): boolean => {
    if (rect.width < 1 || rect.height < 1) return false;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (Number.parseFloat(style.opacity || "1") === 0) return false;
    return true;
  };

  const textOf = (el: Element): string =>
    (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120);

  const scrollable = (el: Element): boolean => {
    const style = getComputedStyle(el);
    return ["hidden", "clip", "auto", "scroll"].includes(style.overflowX) ||
      ["hidden", "clip", "auto", "scroll"].includes(style.overflowY);
  };

  // An element inside a scroll container is cut by that container, not by the
  // page box; CLIPPED_CONTENT reports it, so HORIZONTAL_OVERFLOW should not.
  const insideScrollContainer = (el: Element): boolean => {
    for (let node = el.parentElement; node && node !== doc.documentElement; node = node.parentElement) {
      if (scrollable(node)) return true;
    }
    return false;
  };

  const HIDDEN_PATTERNS = /katex-mathml|sr-only|visually-?hidden|screen-reader-text|visuallyhidden/i;

  // KaTeX, accessibility helpers and image-replacement patterns hide real text
  // in 1x1 clipped boxes. Those are not print defects.
  const visuallyHidden = (el: Element, style: CSSStyleDeclaration, rect: DOMRect): boolean => {
    const small = rect.width <= 2 && rect.height <= 2;
    if (!small) return false;
    const classes = `${el.className ?? ""} ${el.parentElement?.className ?? ""}`;
    if (HIDDEN_PATTERNS.test(classes)) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    return ["absolute", "fixed"].includes(style.position) && (style.clip !== "auto" || style.clipPath !== "none");
  };

  const box = (el: Element, rect: DOMRect, extra: Partial<RawBox> = {}): RawBox => ({
    selector: selectorFor(el),
    tag: el.tagName.toLowerCase(),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    text: textOf(el),
    ...extra,
  });

  const all = Array.from(doc.body ? doc.body.querySelectorAll("*") : []);
  // The printable width is the viewport width: the context viewport is sized to
  // the page content box, which is what Chromium's print layout uses as well.
  // document.scrollWidth grows with the overflowing element, so it cannot be the
  // reference for "will this be clipped".
  const docWidth = window.innerWidth;
  const pageHeight = window.innerHeight;

  const overflowing: { score: number; item: RawBox }[] = [];
  const clipped: { score: number; item: RawBox }[] = [];
  const fixedOrSticky: RawBox[] = [];
  const tallBlocks: { score: number; item: RawBox }[] = [];

  for (const el of all) {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const rect = el.getBoundingClientRect();
    if (!isVisible(el, rect)) {
      if ((style.position === "fixed" || style.position === "sticky") && rect.width > 0 && rect.height > 0) {
        if (fixedOrSticky.length < maxSamples) fixedOrSticky.push(box(el, rect, { position: style.position }));
      }
      continue;
    }

    const right = rect.right + window.scrollX;
    if (right > docWidth + 2 && !insideScrollContainer(el)) {
      overflowing.push({ score: right - docWidth, item: box(el, rect, { overflowRight: Math.round(right - docWidth) }) });
    }

    const clipsX =
      (style.overflowX === "hidden" || style.overflowX === "clip" || style.overflowX === "auto" || style.overflowX === "scroll") &&
      el.scrollWidth > el.clientWidth + 2 &&
      el.clientWidth > 0;
    const clipsY =
      (style.overflowY === "hidden" || style.overflowY === "clip") &&
      el.scrollHeight > el.clientHeight + 2 &&
      el.clientHeight > 0;
    if ((clipsX || clipsY) && !visuallyHidden(el, style, rect)) {
      const hiddenArea =
        Math.max(0, el.scrollWidth - el.clientWidth) * Math.max(1, el.clientHeight) +
        Math.max(0, el.scrollHeight - el.clientHeight) * Math.max(1, el.clientWidth);
      if ((el.textContent ?? "").trim().length > 0 || el.tagName === "IMG" || el.tagName === "SVG") {
        clipped.push({
          score: hiddenArea,
          item: box(el, rect, {
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            overflowRight: Math.max(0, el.scrollWidth - el.clientWidth),
            overflowBottom: Math.max(0, el.scrollHeight - el.clientHeight),
          }),
        });
      }
    }

    if ((style.position === "fixed" || style.position === "sticky") && rect.height >= 8 && rect.width >= 8) {
      if (fixedOrSticky.length < maxSamples) fixedOrSticky.push(box(el, rect, { position: style.position }));
    }

    if (rect.height > pageHeight * 0.9 && (el.textContent ?? "").trim().length > 40) {
      // Only the outermost tall element matters; its children repeat the same signal.
      if (el.parentElement && el.parentElement.getBoundingClientRect().height >= rect.height - 2) continue;
      tallBlocks.push({ score: rect.height, item: box(el, rect, { overflowBottom: Math.round(rect.height) }) });
    }
  }

  const top = (list: { score: number; item: RawBox }[], limit = maxSamples) =>
    list
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => entry.item);

  const images = Array.from(doc.images);
  const imgBase = (img: HTMLImageElement) => {
    const src = img.currentSrc || img.src || "";
    const rect = img.getBoundingClientRect();
    return {
      src: src.startsWith("data:") ? `data:(${src.length} chars)` : src.slice(0, 300),
      complete: img.complete,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      renderedWidth: Math.round(rect.width),
      renderedHeight: Math.round(rect.height),
      loading: img.getAttribute("loading"),
    };
  };
  const imageReports: RawImage[] = images.map((img) => {
    const base = imgBase(img);
    let reason = "";
    if (!img.complete) reason = "not-loaded";
    else if (img.naturalWidth === 0) reason = "decode-failed";
    else if (img.naturalWidth <= 1 || img.naturalHeight <= 1) reason = "tracking-pixel";
    else if (base.renderedWidth < 2 || base.renderedHeight < 2) reason = "zero-size";
    return { ...base, reason };
  });

  const fontFaces: RawFontFace[] = [];
  try {
    doc.fonts.forEach((face) => {
      fontFaces.push({ family: face.family, weight: face.weight, style: face.style, status: face.status });
    });
  } catch {
    // FontFaceSet iteration is not available in very old engines; ignore.
  }

  const headings = Array.from(doc.querySelectorAll("h1,h2,h3")).map((el) => ({
    level: Number(el.tagName.slice(1)),
    text: textOf(el).slice(0, 100),
  }));

  const katexErrors = Array.from(doc.querySelectorAll(".katex-error")).map((el) => textOf(el).slice(0, 120));
  // KaTeX emits a hidden MathML copy of every formula for assistive tech; only
  // count MathML that is actually rendered by the browser.
  const mathmlNodes = Array.from(doc.querySelectorAll("math")).filter((el) => !el.closest(".katex"));
  const mathmlCollapsed = mathmlNodes.filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.height < 2 || rect.width < 2;
  }).length;

  // KaTeX keeps a hidden MathML copy of each formula for assistive tech; it is
  // not painted, so it must not count as page text that should reach the PDF.
  let bodyText = "";
  try {
    const hideStyle = doc.createElement("style");
    hideStyle.textContent = ".katex-mathml{display:none!important}";
    doc.head.append(hideStyle);
    bodyText = (doc.body?.innerText ?? "").slice(0, 400_000);
    hideStyle.remove();
  } catch {
    bodyText = (doc.body?.innerText ?? "").slice(0, 400_000);
  }

  return {
    url: doc.location.href,
    title: doc.title,
    lang: doc.documentElement.lang || "",
    charset: doc.characterSet,
    readyState: doc.readyState,
    documentWidth: docWidth,
    documentScrollWidth: doc.documentElement.scrollWidth,
    documentHeight: Math.max(doc.documentElement.scrollHeight, doc.body?.scrollHeight ?? 0),
    bodyTextLength: (doc.body?.innerText ?? "").replace(/\s+/g, " ").trim().length,
    bodyText,
    headings,
    horizontalOverflow: top(overflowing),
    clipped: top(clipped),
    fixedOrSticky: fixedOrSticky.slice(0, maxSamples),
    tallBlocks: top(tallBlocks),
    images: imageReports,
    imageCount: images.length,
    svgCount: doc.querySelectorAll("svg").length,
    canvasCount: doc.querySelectorAll("canvas").length,
    videoCount: doc.querySelectorAll("video").length,
    iframeCount: doc.querySelectorAll("iframe").length,
    fonts: fontFaces,
    fontStatus: doc.fonts?.status ?? "unknown",
    math: {
      katex: doc.querySelectorAll(".katex").length,
      katexErrors,
      mathjax: doc.querySelectorAll("mjx-container").length,
      mathml: mathmlNodes.length,
      mathmlCollapsed,
    },
    hiddenNodes: Array.from(doc.querySelectorAll("[hidden]")).length,
    pageBreaks: {
      before: Array.from(doc.querySelectorAll("*")).filter((el) => getComputedStyle(el).breakBefore === "page").length,
      after: Array.from(doc.querySelectorAll("*")).filter((el) => getComputedStyle(el).breakAfter === "page").length,
    },
  };
}
