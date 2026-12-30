import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, rootEntry, samplePdfPath, setup, tempDir, writeCloudFolder } from "./helpers.js";
import { createEngine } from "../src/engine.js";
import { FixtureCloud } from "../src/transport/fixture.js";
import { seedDemoLibrary } from "../src/seed.js";
import { EngineError } from "../src/errors.js";

afterAll(cleanupTempDirs);

const eventKinds = (store: { listEvents: (account: string, limit: number) => { kind: string }[] }, account = "test"): string[] =>
  store.listEvents(account, 500).map((event) => event.kind);

describe("upload state machine", () => {
  it("walks local → blobs → root → cloud-visible with honest evidence", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const pdfPath = samplePdfPath(context.home);
      const { op } = await context.engine.send({ filePath: pdfPath, source: "test", folder: "Papers" });
      expect(op.state).toBe("local");
      expect(context.engine.library({ includeHidden: true }).items.find((item) => item.id === op.doc_uuid)?.sync.level).toBe("local");

      const driven = await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      expect(driven.reached).toBe(true);
      expect(driven.op.state).toBe("cloud-visible");
      expect(driven.op.verified_at).not.toBeNull();
      expect(driven.op.device_verified_at).toBeNull();

      const entry = rootEntry(context.cloud, op.doc_uuid);
      expect(entry).toBeDefined();
      expect(entry?.hash).toBe(op.item_index_hash);

      const view = context.engine.op(op.op_id);
      expect(view.level).toBe("cloud-visible");
      expect(view.evidence.strictDeviceProof).toBe(false);
      expect(view.evidence.source).toBe("root-read");
      expect(eventKinds(context.engine.store)).toEqual(expect.arrayContaining(["op.created", "op.blob-uploaded", "op.root-committed", "op.cloud-visible"]));
    } finally {
      context.close();
    }
  });

  it("rebases and retries when the root generation moved (412)", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      context.cloud.setFaults({ forceRootConflicts: 1 });
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test" });
      const driven = await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      expect(driven.op.state).toBe("cloud-visible");
      expect(eventKinds(context.engine.store)).toContain("op.root-conflict");
      const entries = context.cloud.readRootEntries().entries.filter((entry) => entry.id === op.doc_uuid);
      expect(entries).toHaveLength(1);
    } finally {
      context.close();
    }
  });

  it("rebases when a stale generation was read", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      context.cloud.setFaults({ staleGenerationReads: 1 });
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test" });
      const driven = await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      expect(driven.op.state).toBe("cloud-visible");
      expect(context.cloud.readRootEntries().entries.filter((entry) => entry.id === op.doc_uuid)).toHaveLength(1);
    } finally {
      context.close();
    }
  });

  it("resolves a lost commit response by reading the root back, without a new document", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      context.cloud.setFaults({ loseCommitResponses: 1 });
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test" });
      const driven = await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      expect(driven.op.state).toBe("cloud-visible");
      expect(eventKinds(context.engine.store)).toContain("op.root-committed-after-lost-response");
      expect(context.cloud.readRootEntries().entries.filter((entry) => entry.id === op.doc_uuid)).toHaveLength(1);
      expect(context.engine.store.listOps("test")).toHaveLength(1);
    } finally {
      context.close();
    }
  });

  it("is idempotent across repeated advances: one document, one root entry", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test" });
      await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      const writesAfterFirst = context.cloud.stats.writeBlob;
      await context.engine.advance(op.op_id);
      await context.engine.advance(op.op_id);
      expect(context.cloud.stats.writeBlob).toBe(writesAfterFirst);
      expect(context.cloud.readRootEntries().entries.filter((entry) => entry.id === op.doc_uuid)).toHaveLength(1);
    } finally {
      context.close();
    }
  });

  it("replays after a crash without minting a second document identity", async () => {
    const home = tempDir();
    const cloudDir = join(home, "cloud");
    seedDemoLibrary({ dir: cloudDir, accountId: "test" });
    const firstCloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const firstEngine = createEngine({ home, transport: firstCloud, accountId: "test" });
    let opId = "";
    let docId = "";
    try {
      await firstEngine.refresh();
      const { op } = await firstEngine.send({ filePath: samplePdfPath(home), source: "test" });
      opId = op.op_id;
      docId = op.doc_uuid;
      firstCloud.setFaults({ failReadRoot: 99999 });
      const failed = await firstEngine.drive(op.op_id, { until: "cloud", timeoutMs: 2000 });
      expect(failed.reached).toBe(false);
      expect(failed.op.state).toBe("error");
      expect(failed.op.stage).toBe("root");
      expect(rootEntry(firstCloud, docId)).toBeUndefined();
    } finally {
      firstEngine.close();
    }

    const secondCloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const secondEngine = createEngine({ home, transport: secondCloud, accountId: "test" });
    try {
      const writesBefore = secondCloud.stats.writeBlob;
      const resumed = await secondEngine.drive(opId, { until: "cloud", timeoutMs: 5000 });
      expect(resumed.reached).toBe(true);
      expect(resumed.op.doc_uuid).toBe(docId);
      expect(secondEngine.store.listOps("test")).toHaveLength(1);
      expect(rootEntry(secondCloud, docId)?.hash).toBe(resumed.op.item_index_hash);
      // the child blobs were already recorded as uploaded, so the replay only writes the root index
      expect(secondCloud.stats.writeBlob - writesBefore).toBe(1);
    } finally {
      secondEngine.close();
    }
  });

  it("reuses an operation for the same idempotency key instead of creating a duplicate", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const pdfPath = samplePdfPath(context.home);
      const first = await context.engine.send({ filePath: pdfPath, source: "test", idempotencyKey: "same-key" });
      await context.engine.drive(first.op.op_id, { until: "cloud", timeoutMs: 5000 });
      const second = await context.engine.send({ filePath: pdfPath, source: "test", idempotencyKey: "same-key" });
      expect(second.reused).toBe(true);
      expect(second.op.op_id).toBe(first.op.op_id);
      expect(context.engine.store.listOps("test")).toHaveLength(1);
      expect(context.cloud.readRootEntries().entries.filter((entry) => entry.id === first.op.doc_uuid)).toHaveLength(1);
    } finally {
      context.close();
    }
  });

  it("sends the same PDF twice as two documents when asked to", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const pdfPath = samplePdfPath(context.home);
      const first = await context.engine.send({ filePath: pdfPath, source: "test" });
      const second = await context.engine.send({ filePath: pdfPath, source: "test" });
      expect(first.op.doc_uuid).not.toBe(second.op.doc_uuid);
      await context.engine.drive(first.op.op_id, { until: "cloud", timeoutMs: 5000 });
      await context.engine.drive(second.op.op_id, { until: "cloud", timeoutMs: 5000 });
      const entries = context.cloud.readRootEntries().entries.map((entry) => entry.id);
      expect(entries).toContain(first.op.doc_uuid);
      expect(entries).toContain(second.op.doc_uuid);
    } finally {
      context.close();
    }
  });

  it("places a document in a folder resolved by name, and rejects an unknown folder", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const folderId = writeCloudFolder(context.cloudDir, "Math notes");
      await context.engine.refresh();
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test", folder: "Math notes" });
      expect(op.parent).toBe(folderId);
      await expect(context.engine.send({ filePath: samplePdfPath(context.home, "Other"), source: "test", folder: "Nope" })).rejects.toThrow(EngineError);
    } finally {
      context.close();
    }
  });

  it("keeps HTML on the same pipeline via the converter interface", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const htmlPath = join(context.home, "article.html");
      writeFileSync(htmlPath, "<html><head><title>An article</title></head><body><h1>An article</h1><p>Converted locally.</p></body></html>");
      const { op, converted } = await context.engine.send({ filePath: htmlPath, source: "test" });
      expect(converted).toBe(true);
      expect(op.title).toBe("An article");
      const driven = await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      expect(driven.op.state).toBe("cloud-visible");
      const item = context.engine.library({ includeHidden: true }).items.find((candidate) => candidate.id === op.doc_uuid);
      expect(item?.kind).toBe("pdf");
    } finally {
      context.close();
    }
  });

  it("refuses to write a root when the account reports an unknown schema", async () => {
    const home = tempDir();
    const cloudDir = join(home, "cloud");
    seedDemoLibrary({ dir: cloudDir, accountId: "test", schemaVersion: 9 });
    const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const engine = createEngine({ home, transport: cloud, accountId: "test" });
    try {
      const { op } = await engine.send({ filePath: samplePdfPath(home), source: "test" });
      const driven = await engine.drive(op.op_id, { until: "cloud", timeoutMs: 3000 });
      expect(driven.op.state).toBe("error");
      expect(driven.op.last_error_code).toBe("UNSUPPORTED_SCHEMA");
      expect(driven.op.retryable).toBe(0);
    } finally {
      engine.close();
    }
  });

  it("separates tablet-sync-observed from device-verified and never fakes device proof", async () => {
    const context = setup({ deviceAutoSync: false });
    try {
      await context.engine.refresh();
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test" });
      const driven = await context.engine.drive(op.op_id, { until: "device", timeoutMs: 1500 });
      expect(driven.reached).toBe(false);
      expect(driven.timedOut).toBe(true);
      expect(driven.op.state).toBe("waiting-for-device");
      expect(context.engine.op(op.op_id).evidence.label).toBe("Waiting for device");

      await context.engine.simulateDeviceSync();
      await context.engine.pollDeviceEvidence();
      const observed = context.engine.op(op.op_id);
      expect(observed.level).toBe("tablet-sync-observed");
      expect(observed.evidence.strictDeviceProof).toBe(false);
      expect(observed.deviceVerifiedAt).toBeNull();

      await context.engine.openOnDevice(op.doc_uuid);
      await context.engine.pollDeviceEvidence();
      const verified = await context.engine.verifyOperation(op.op_id);
      expect(verified.deviceHoldsPdf).toBe(true);
      expect(verified.op.level).toBe("device-verified");
      expect(verified.op.evidence.strictDeviceProof).toBe(true);
      expect(verified.op.deviceVerifiedAt).not.toBeNull();
    } finally {
      context.close();
    }
  });

  it("does not treat another app's broadcast as tablet evidence", async () => {
    const context = setup({ deviceAutoSync: false });
    try {
      await context.engine.refresh();
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test" });
      await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      await context.engine.pollDeviceEvidence();
      expect(context.engine.op(op.op_id).level).toBe("cloud-visible");
      expect(context.engine.deviceEvents()).toHaveLength(0);
    } finally {
      context.close();
    }
  });

  it("marks an upload stale when the cloud root stops referencing it", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test" });
      await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
      void execFileSync;
      const { readFileSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
      const { parseIndex: parse, serializeRootIndex: serialize } = require("@remarkable/protocol") as typeof import("@remarkable/protocol");
      const cloud = JSON.parse(readFileSync(join(context.cloudDir, "cloud.json"), "utf8")) as { generation: number; rootHash: string };
      const rootBytes = readFileSync(join(context.cloudDir, "blobs", cloud.rootHash.slice(0, 2), cloud.rootHash));
      const entries = parse(rootBytes.toString("utf8")).entries.filter((entry) => entry.id !== op.doc_uuid);
      const next = serialize(entries);
      writeFileSync(join(context.cloudDir, "blobs", next.hash.slice(0, 2), next.hash), next.bytes);
      writeFileSync(join(context.cloudDir, "cloud.json"), JSON.stringify({ ...cloud, generation: cloud.generation + 1, rootHash: next.hash }));
      await context.engine.refresh();
      const view = context.engine.op(op.op_id);
      expect(view.state).toBe("error");
      expect(view.error?.code).toBe("STALE");
    } finally {
      context.close();
    }
  });

  it("retries a parked operation on request", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const { op } = await context.engine.send({ filePath: samplePdfPath(context.home), source: "test" });
      context.cloud.setFaults({ failReadRoot: 99999 });
      await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 2000 });
      expect(context.engine.op(op.op_id).state).toBe("error");
      context.cloud.setFaults({});
      context.engine.retry(op.op_id);
      const resumed = await context.engine.drive(op.op_id, { until: "cloud", timeoutMs: 5000 });
      expect(resumed.op.state).toBe("cloud-visible");
    } finally {
      context.close();
    }
  });
});
