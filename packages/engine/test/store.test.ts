import { afterAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { cleanupTempDirs, setup, tempDir } from "./helpers.js";
import { Store } from "../src/store.js";
import { createEngine } from "../src/engine.js";
import { FixtureCloud } from "../src/transport/fixture.js";
import { seedDemoLibrary } from "../src/seed.js";
import { samplePdfPath } from "./helpers.js";

afterAll(cleanupTempDirs);

describe("durable journal", () => {
  it("persists the operation stage, document id and upload records across reopen", async () => {
    const home = tempDir();
    const cloudDir = join(home, "cloud");
    seedDemoLibrary({ dir: cloudDir, accountId: "test" });
    const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
    const engine = createEngine({ home, transport: cloud, accountId: "test" });
    try {
      await engine.refresh();
      const { op } = await engine.send({ filePath: samplePdfPath(home), source: "test" });
      cloud.setFaults({ failReadRoot: 99999 });
      await engine.drive(op.op_id, { until: "cloud", timeoutMs: 1200 });
      expect(engine.op(op.op_id).state).toBe("error");
    } finally {
      engine.close();
    }

    const store = new Store(join(home, "state", "remarkable.db"));
    try {
      const rows = store.listOps("test");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.stage).toBe("root");
      expect(rows[0]?.doc_uuid).toBeTruthy();
      expect(rows[0]?.last_error_code).toBe("ROOT_COMMIT_EXHAUSTED");
      const uploads = store.listUploads(rows[0]!.op_id);
      expect(uploads.length).toBe(5); // content, metadata, pagedata, pdf, item index
      const item = store.getItem("test", rows[0]!.doc_uuid);
      expect(item?.origin).toBe("local");
      expect(item?.pdf_hash).toBeTruthy();
      const events = store.listEvents("test", 100).map((event) => event.kind);
      expect(events).toContain("op.created");
    } finally {
      store.close();
    }
  });

  it("keeps both the current and the previous root snapshot", async () => {
    const context = setup();
    try {
      await context.engine.refresh();
      const first = context.engine.store.getRootState("test").current_hash!;
      const { writeCloudDocument } = await import("./helpers.js");
      writeCloudDocument({ cloudDir: context.cloudDir, name: "Newer" });
      await context.engine.refresh();
      const state = context.engine.store.getRootState("test");
      expect(state.previous_hash).toBe(first);
      expect(context.engine.store.getRootSnapshot("test", first)?.payload.length).toBeGreaterThan(0);
      const snapshots = context.engine.store.listRootSnapshots("test", 5);
      expect(snapshots.length).toBe(2);
    } finally {
      context.close();
    }
  });
});
