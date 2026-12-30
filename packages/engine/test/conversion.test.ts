import { afterAll, describe, expect, it } from "vitest";
import { afterEach } from "vitest";
import { BoundedQueue } from "../src/converter/queue.js";
import { EngineError } from "../src/errors.js";
import type { ConversionResult, ConversionWarning, ConverterInput, ConverterOptions, HtmlConverter } from "../src/converter/types.js";
import { buildTextPdf } from "@remarkable/protocol";
import { cleanupTempDirs, rootEntry, setup } from "./helpers.js";
import { sha256 } from "@remarkable/protocol";

afterAll(cleanupTempDirs);

class StubConverter implements HtmlConverter {
  readonly name = "stub-html@1";
  calls: { input: ConverterInput; options?: ConverterOptions }[] = [];
  constructor(private readonly behaviour: (input: ConverterInput, options?: ConverterOptions) => Promise<ConversionResult> | ConversionResult) {}
  async convert(input: ConverterInput, options?: ConverterOptions): Promise<ConversionResult> {
    this.calls.push({ input, options });
    return await this.behaviour(input, options);
  }
}

function result(input: ConverterInput, options: ConverterOptions | undefined, warnings: ConversionWarning[]): ConversionResult {
  const pdf = buildTextPdf({ title: "Converted page", pages: [{ heading: "Converted page", lines: ["Body text from the stub converter."] }] });
  return {
    pdf,
    provenance: {
      converter: "stub-html@1",
      input: input.kind,
      source: input.kind === "url" ? input.url : input.kind === "file" ? input.path : "inline",
      finalUrl: input.kind === "url" ? input.url : "inline",
      sourceBytes: 128,
      sourceSha256: "0".repeat(64),
      title: "Converted page",
      settings: {
        page: { preset: options?.page ?? "rm-2", widthMm: 157.71, heightMm: 210.36, widthCssPx: 596, heightCssPx: 795 },
        marginMm: { topMm: 10, rightMm: 10, bottomMm: 10, leftMm: 10 },
        viewportCss: { width: 520, height: 719 },
        scale: 1,
        readerMode: options?.readerMode ?? false,
        outline: true,
        tagged: true,
        network: "entry-host",
      },
      warnings,
      timings: { totalMs: 12, navigationMs: 5 },
      pageCount: 1,
      startedAt: Date.now(),
      finishedAt: Date.now(),
    },
    meta: { converter: "stub-html@1", source: "stub", title: "Converted page", settings: { page: options?.page ?? "rm-2" } },
  };
}

describe("conversion queue", () => {
  it("never runs more than its limit and keeps going after a failure", async () => {
    const queue = new BoundedQueue(2);
    let running = 0;
    let peak = 0;
    const order: string[] = [];
    const task = (name: string, ms: number, fail = false) => async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running -= 1;
      order.push(name);
      if (fail) throw new Error(`boom ${name}`);
      return name;
    };
    const results = await Promise.allSettled([queue.run(task("a", 30)), queue.run(task("b", 10, true)), queue.run(task("c", 5)), queue.run(task("d", 5))]);
    expect(peak).toBe(2);
    expect(order).toHaveLength(4);
    expect(results.filter((entry) => entry.status === "rejected")).toHaveLength(1);
    expect(queue.stats()).toMatchObject({ completed: 3, failed: 1, running: 0, queued: 0 });
  });

  it("rejects queued work after close", async () => {
    const queue = new BoundedQueue(1);
    const first = queue.run(async () => new Promise((resolve) => setTimeout(() => resolve("done"), 20)));
    const queued = queue.run(async () => "never");
    queue.close();
    await expect(queued).rejects.toThrow(/closed/);
    await expect(first).resolves.toBe("done");
  });
});

describe("conversion through the send pipeline", () => {
  it("persists provenance, settings and warnings on the operation and the item", async () => {
    const converter = new StubConverter((input, options) => result(input, options, [{ code: "HORIZONTAL_OVERFLOW", severity: "warn", message: "1 element extends past the printable width" }]));
    const context = setup({ converter });
    try {
      await context.engine.refresh();
      const { op } = await context.engine.send({ html: { kind: "html", value: "<html><body>hello</body></html>" }, source: "test", conversion: { page: "a4", marginMm: 15 } });
      expect(converter.calls).toHaveLength(1);
      expect(converter.calls[0]?.options).toMatchObject({ page: "a4", marginMm: 15 });

      const driven = await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      expect(driven.op.state).toBe("cloud-visible");
      const view = context.engine.op(op.op_id);
      expect(view.conversion?.settings.page.preset).toBe("a4");
      expect(view.conversion?.warnings.map((warning) => warning.code)).toContain("HORIZONTAL_OVERFLOW");

      const item = context.engine.library({ includeHidden: true }).items.find((candidate) => candidate.id === op.doc_uuid);
      expect(item?.conversion?.page).toBe("a4");
      expect(item?.conversion?.warnings.map((warning) => warning.code)).toContain("HORIZONTAL_OVERFLOW");
      const stored = context.engine.store.getItem("test", op.doc_uuid);
      expect(JSON.parse(stored!.conversion_json!).timings.totalMs).toBe(12);
      // the compact summary travels inside the uploaded content blob
      expect(stored!.content_json).toContain('"converter":"stub-html@1"');
    } finally {
      context.close();
    }
  });

  it("previews without sending, then uploads exactly the previewed bytes", async () => {
    let calls = 0;
    const converter = new StubConverter((input, options) => {
      calls += 1;
      return result(input, options, []);
    });
    const context = setup({ converter });
    try {
      await context.engine.refresh();
      const preview = await context.engine.preview({ html: { kind: "url", value: "https://example.test/article" }, source: "test" });
      expect(preview.pageCount).toBe(1);
      expect(preview.previewId).toMatch(/^prev_/);
      const previewPath = context.engine.previewPdf(preview.previewId);
      expect(previewPath.bytes).toBeGreaterThan(500);
      expect(calls).toBe(1);
      expect(context.engine.library().items.filter((item) => item.origin === "local")).toHaveLength(0);

      const { op } = await context.engine.send({ previewId: preview.previewId, source: "test", folder: "Papers" });
      expect(calls).toBe(1); // no second conversion
      const driven = await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      expect(driven.op.state).toBe("cloud-visible");
      const cloudEntry = rootEntry(context.cloud, op.doc_uuid);
      expect(cloudEntry).toBeDefined();
      const itemIndex = context.cloud.readItemIndex(op.doc_uuid);
      const pdfEntry = itemIndex.find((entry) => entry.id.endsWith(".pdf"))!;
      const cloudBytes = await context.cloud.readBlob(pdfEntry.hash, `${op.doc_uuid}.pdf`);
      expect(sha256(cloudBytes)).toBe(preview.pdfHash);
      const localBytes = context.engine.blobs.get(preview.pdfHash);
      expect(sha256(localBytes)).toBe(sha256(cloudBytes));
      expect(context.engine.op(op.op_id).conversion?.source).toBe("https://example.test/article");
    } finally {
      context.close();
    }
  });

  it("refuses to create an operation when the converter fails hard", async () => {
    const converter = new StubConverter(() => {
      throw new EngineError("CONVERTER_FAILED", "NO_SELECTABLE_TEXT: the PDF has no extractable text", { details: { code: "NO_SELECTABLE_TEXT" } });
    });
    const context = setup({ converter });
    try {
      await context.engine.refresh();
      await expect(context.engine.send({ html: { kind: "html", value: "<p></p>" }, source: "test" })).rejects.toThrow(/NO_SELECTABLE_TEXT/);
      expect(context.engine.store.listOps("test")).toHaveLength(0);
      expect(context.engine.library({ includeHidden: true }).items.filter((item) => item.origin === "local")).toHaveLength(0);
      expect(context.engine.store.listEvents("test", 50).map((event) => event.kind)).not.toContain("op.created");
    } finally {
      context.close();
    }
  });
});
