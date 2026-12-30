import { describe, expect, it } from "vitest";
import { normalizeInput, resolveSettings } from "../src/options.js";
import { redactUrl } from "../src/redact.js";
import { ConversionError } from "../src/errors.js";

describe("redactUrl", () => {
  it("drops credentials, query strings and fragments", () => {
    expect(redactUrl("https://alice:pa55@example.com/paper.pdf?token=abc&x=1#sec-2")).toBe("https://example.com/paper.pdf");
  });
  it("keeps local paths readable", () => {
    expect(redactUrl("file:///Users/someone/notes.html")).toBe("file:///Users/someone/notes.html");
    expect(redactUrl("/tmp/notes.html")).toBe("notes.html");
  });
  it("keeps data urls opaque", () => {
    expect(redactUrl("data:image/png;base64,AAAA")).toBe("data:");
  });
});

describe("normalizeInput", () => {
  it("classifies urls, files and html", () => {
    expect(normalizeInput("https://example.com/a")).toEqual({ kind: "url", url: "https://example.com/a" });
    expect(normalizeInput("fixtures/article.html")).toEqual({ kind: "file", path: "fixtures/article.html" });
    expect(normalizeInput("<!doctype html><p>x</p>")).toMatchObject({ kind: "html" });
    expect(normalizeInput({ kind: "html", html: "<p>x</p>" })).toMatchObject({ kind: "html" });
  });
  it("rejects schemes it cannot load", () => {
    expect(() => normalizeInput("javascript:alert(1)")).toThrow(ConversionError);
    expect(() => normalizeInput("chrome://settings")).toThrow(/unsupported input scheme/);
  });
});

describe("resolveSettings", () => {
  const base = { input: { kind: "file" as const, path: "x.html" } };

  it("defaults to the reMarkable 2 page box with 10 mm margins", () => {
    const settings = resolveSettings(base);
    expect(settings.page).toMatchObject({ preset: "rm-2", widthMm: 157.71, heightMm: 210.36 });
    expect(settings.page.widthCssPx).toBeCloseTo(596.07, 1);
    expect(settings.viewportCss).toEqual({ width: 520, height: 719 });
    expect(settings.media).toBe("print");
    expect(settings.scale).toBe(1);
    expect(settings.outline).toBe(true);
    expect(settings.tagged).toBe(true);
  });

  it("accepts presets and custom boxes", () => {
    expect(resolveSettings({ ...base, page: "a4" }).page.widthMm).toBe(210);
    const custom = resolveSettings({ ...base, page: { widthMm: 100, heightMm: 150 }, marginMm: 5 });
    expect(custom.page.preset).toBe("custom");
    expect(custom.viewportCss.width).toBe(340);
  });

  it("rejects impossible geometry and scale", () => {
    expect(() => resolveSettings({ ...base, page: { widthMm: 40, heightMm: 40 }, marginMm: 30 })).toThrow(/no printable area/);
    expect(() => resolveSettings({ ...base, scale: 3 })).toThrow(/scale must be/);
    expect(() => resolveSettings({ ...base, page: "a5" as never })).toThrow(/unknown page preset/);
  });

  it("never lets a step timeout exceed the total budget", () => {
    const settings = resolveSettings({ ...base, timeouts: { totalMs: 1000 } });
    expect(settings.timeouts.navigationMs).toBeLessThanOrEqual(1000);
    expect(settings.settle.maxSettleMs).toBeLessThanOrEqual(1000);
  });
});
