import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { cleanupTempDirs, samplePdfPath, setup, type TestSetup } from "./helpers.js";
import { createEngineServer, type RunningServer } from "../src/server.js";

afterAll(cleanupTempDirs);

describe("local engine API", () => {
  let context: TestSetup;
  let server: RunningServer;

  beforeAll(async () => {
    context = setup();
    await context.engine.refresh();
    server = await createEngineServer({ port: 0, engine: context.engine, backgroundRefresh: false });
  });

  afterAll(async () => {
    await server.close();
    context.close();
  });

  const get = async (path: string): Promise<Response> => fetch(`${server.url}${path}`);
  const post = async (path: string, body?: unknown): Promise<Response> =>
    fetch(`${server.url}${path}`, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }) });

  it("reports health and status without touching the network", async () => {
    const before = { ...context.cloud.stats };
    const health = (await (await get("/api/health")).json()) as { ok: boolean; mode: string };
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("fixture");
    const status = (await (await get("/api/status")).json()) as { status: { catalog: { visible: number } } };
    expect(status.status.catalog.visible).toBe(8);
    expect(context.cloud.stats.readRoot).toBe(before.readRoot);
  });

  it("serves the cached library and a refresh result", async () => {
    const library = (await (await get("/api/library")).json()) as { library: { items: unknown[]; counts: { visible: number } } };
    expect(library.library.counts.visible).toBe(8);
    const refreshed = (await (await post("/api/refresh", { force: false })).json()) as { ok: boolean; outcome: { changed: boolean; requests: number } };
    expect(refreshed.ok).toBe(true);
    expect(refreshed.outcome.changed).toBe(false);
    expect(refreshed.outcome.requests).toBe(1);
  });

  it("accepts a drag-and-drop upload and reports an honest state", async () => {
    const pdfPath = samplePdfPath(context.home, "Dropped paper");
    const response = await post("/api/send", { path: pdfPath, folder: "Papers" });
    const body = (await response.json()) as { ok: boolean; op: { opId: string; level: string; docId: string } };
    expect(body.ok).toBe(true);
    expect(body.op.docId).toBe(body.op.docId);
    const op = (await (await post(`/api/ops/${body.op.opId}/advance`)).json()) as { op: { level: string; evidence: { strictDeviceProof: boolean } } };
    expect(op.op.level).toBe("cloud-visible");
    expect(op.op.evidence.strictDeviceProof).toBe(false);

    const ops = (await (await get("/api/ops")).json()) as { ops: { opId: string }[] };
    expect(ops.ops.some((candidate) => candidate.opId === body.op.opId)).toBe(true);
  });

  it("streams a PDF for the reading pane and marks it cached afterwards", async () => {
    const library = (await (await get("/api/library")).json()) as { library: { items: { id: string; kind: string }[] } };
    const target = library.library.items.find((item) => item.kind === "pdf")!;
    const response = await get(`/api/items/${target.id}/pdf`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe("%PDF-");
    const cached = await get(`/api/items/${target.id}/pdf`);
    expect(cached.headers.get("x-remarkable-cached")).toBe("1");
  });

  it("simulates the fixture tablet and moves the operation to tablet-sync-observed only", async () => {
    const send = await post("/api/send", { path: samplePdfPath(context.home, "Device paper") });
    const body = (await send.json()) as { op: { opId: string } };
    await post(`/api/ops/${body.op.opId}/advance`);
    const sync = (await (await post("/api/device/sync")).json()) as { ok: boolean; newEvents: number };
    expect(sync.ok).toBe(true);
    expect(sync.newEvents).toBeGreaterThan(0);
    const op = (await (await get(`/api/ops/${body.op.opId}`)).json()) as { op: { level: string; deviceVerifiedAt: number | null } };
    expect(op.op.level).toBe("tablet-sync-observed");
    expect(op.op.deviceVerifiedAt).toBeNull();
  });

  it("returns a typed error envelope for an unknown route and an unknown item", async () => {
    const missing = await get("/api/does-not-exist");
    expect(missing.status).toBe(404);
    const body = (await missing.json()) as { ok: boolean; error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
    const noItem = await get("/api/items/nope/pdf");
    expect(noItem.status).toBe(404);
  });

  it("exposes the event log for evidence", async () => {
    const events = (await (await get("/api/events?limit=20")).json()) as { events: { kind: string }[] };
    expect(events.events.some((event) => event.kind === "op.cloud-visible")).toBe(true);
  });
});
