import { afterAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { corruptRootBlob, cleanupTempDirs, setup, tempDir, writeCloudDocument, writeCloudFolder } from "./helpers.js";
import { seedFixtureCloud } from "../src/seed.js";
import { FixtureCloud } from "../src/transport/fixture.js";
import { createEngine } from "../src/engine.js";

afterAll(cleanupTempDirs);

describe("catalog reconciliation", () => {
  it("cold reconcile reads the root, every item index and the metadata blobs", async () => {
    const context = setup();
    try {
      const outcome = await context.engine.refresh();
      expect(outcome.changed).toBe(true);
      expect(outcome.itemCount).toBe(8);
      const library = context.engine.library();
      expect(library.counts.visible).toBe(8);
      expect(library.counts.documents).toBe(5);
      expect(library.counts.folders).toBe(3);
      expect(library.items.every((item) => item.sync.level === "cloud-visible")).toBe(true);
      expect(library.items.every((item) => item.sync.strictDeviceProof === false)).toBe(true);
    } finally {
      context.close();
    }
  });

  it("warm no-change reconcile costs exactly one root GET and no blob reads", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const before = { ...context.cloud.stats };
      const warm = await context.engine.refresh();
      expect(warm.changed).toBe(false);
      expect(context.cloud.stats.readRoot - before.readRoot).toBe(1);
      expect(context.cloud.stats.readBlob - before.readBlob).toBe(0);
      expect(warm.requests).toBe(1);
    } finally {
      context.close();
    }
  });

  it("fetches only the changed item index and its metadata", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const before = { ...context.cloud.stats };
      const injected = writeCloudDocument({ cloudDir: context.cloudDir, name: "Arrived from the official app" });
      const outcome = await context.engine.refresh();
      expect(outcome.changed).toBe(true);
      expect(outcome.itemsAdded).toBe(1);
      expect(context.cloud.stats.readRoot - before.readRoot).toBe(1);
      expect(context.cloud.stats.readBlob - before.readBlob).toBe(4); // root + item index + metadata + content, and nothing for unchanged items
      const library = context.engine.library();
      expect(library.items.some((item) => item.id === injected.documentId)).toBe(true);
    } finally {
      context.close();
    }
  });

  it("keeps unknown metadata and content fields verbatim", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const injected = writeCloudDocument({
        cloudDir: context.cloudDir,
        name: "Forward compatible",
        metadataExtra: { futureField: { nested: [1, 2] }, metadatamodified: true },
        contentExtra: { pageCount: 12, futureContent: "keep me" },
      });
      await context.engine.refresh();
      const row = context.engine.store.getItem("test", injected.documentId);
      expect(row).toBeDefined();
      expect(row?.page_count).toBe(12);
      const unknown = JSON.parse(row!.unknown_json ?? "{}") as { metadata?: Record<string, unknown>; content?: Record<string, unknown> };
      expect(unknown.metadata?.["futureField"]).toEqual({ nested: [1, 2] });
      expect(unknown.content?.["futureContent"]).toBe("keep me");
    } finally {
      context.close();
    }
  });

  it("survives an unparsable metadata blob by keeping the item visible", async () => {
    const context = setup();
    try {
      const injected = writeCloudDocument({ cloudDir: context.cloudDir, name: "Broken metadata", metadataRaw: "}{ not json" });
      const outcome = await context.engine.refresh();
      expect(outcome.changed).toBe(true);
      const library = context.engine.library();
      const item = library.items.find((candidate) => candidate.id === injected.documentId);
      expect(item).toBeDefined();
      expect(item?.name).toBe("");
      expect(item?.kind).toBe("pdf"); // content still says pdf; only the metadata blob was unreadable
    } finally {
      context.close();
    }
  });

  it("hides trashed and orphaned items but keeps them in the store", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const trashed = writeCloudDocument({ cloudDir: context.cloudDir, name: "In the trash", parent: "trash" });
      const orphan = writeCloudDocument({ cloudDir: context.cloudDir, name: "Orphaned", parent: "00000000-0000-4000-8000-000000000000" });
      await context.engine.refresh();
      const visible = context.engine.library();
      expect(visible.items.some((item) => item.id === trashed.documentId)).toBe(false);
      expect(visible.items.some((item) => item.id === orphan.documentId)).toBe(false);
      const all = context.engine.library({ includeHidden: true });
      expect(all.items.find((item) => item.id === trashed.documentId)?.hiddenReason).toBe("trash");
      expect(all.items.find((item) => item.id === orphan.documentId)?.hiddenReason).toBe("orphan");
      expect(all.counts.hidden).toBeGreaterThanOrEqual(2);
    } finally {
      context.close();
    }
  });

  it("keeps the previous good tree when the root blob is corrupt", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      corruptRootBlob(context.cloudDir);
      const outcome = await context.engine.refresh({ force: true });
      expect(outcome.stale).toBe(true);
      expect(outcome.error).toContain("ROOT_UNREADABLE");
      const library = context.engine.library();
      expect(library.counts.visible).toBe(8);
      expect(library.stale).toBe(true);
    } finally {
      context.close();
    }
  });

  it("keeps the previous tree when the root read fails", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      context.cloud.setFaults({ failReadRoot: 99 });
      const outcome = await context.engine.refresh({ force: true });
      expect(outcome.stale).toBe(true);
      expect(context.engine.library().counts.visible).toBe(8);
    } finally {
      context.close();
    }
  });

  it("marks the catalog stale but still usable for an unknown future schema", async () => {
    const home = tempDir();
    const cloudDir = join(home, "cloud");
    seedFixtureCloud({ dir: cloudDir, items: 10, folders: 2, pdfDocuments: 2, seed: 4, accountId: "test", schemaVersion: 6 });
    const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const engine = createEngine({ home, transport: cloud, accountId: "test" });
    try {
      const outcome = await engine.refresh();
      expect(outcome.stale).toBe(true);
      expect(outcome.error).toContain("UNSUPPORTED_SCHEMA");
      expect(engine.library().counts.items).toBe(0);
    } finally {
      engine.close();
    }
  });

  it("records an account-scoped snapshot with the previous root retained", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const first = context.engine.store.getRootState("test");
      writeCloudDocument({ cloudDir: context.cloudDir, name: "Second generation" });
      await context.engine.refresh();
      const second = context.engine.store.getRootState("test");
      expect(second.previous_hash).toBe(first.current_hash);
      expect(second.current_generation).toBeGreaterThan(first.current_generation);
      const snapshots = context.engine.store.listRootSnapshots("test", 10);
      expect(snapshots.length).toBeGreaterThanOrEqual(2);
    } finally {
      context.close();
    }
  });

  it("caches a PDF by its own hash and never refetches it", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const item = context.engine.library().items.find((candidate) => candidate.kind === "pdf" && candidate.pdf.hash !== null)!;
      const first = await context.engine.openDocument(item.id);
      expect(first.cached).toBe(false);
      const before = { ...context.cloud.stats };
      const second = await context.engine.openDocument(item.id);
      expect(second.cached).toBe(true);
      expect(second.path).toBe(first.path);
      expect(context.cloud.stats.readBlob - before.readBlob).toBe(0);
      expect(context.engine.library().items.find((candidate) => candidate.id === item.id)?.pdf.cached).toBe(true);
    } finally {
      context.close();
    }
  });

  it("resolves folders by name and lists a folder's children", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const folderId = writeCloudFolder(context.cloudDir, "Reading queue");
      const doc = writeCloudDocument({ cloudDir: context.cloudDir, name: "Queued paper", parent: folderId });
      await context.engine.refresh();
      const library = context.engine.library();
      expect(library.folders.some((folder) => folder.id === folderId && folder.count === 1)).toBe(true);
      expect(library.items.find((item) => item.id === doc.documentId)?.parent).toBe(folderId);
    } finally {
      context.close();
    }
  });
});
