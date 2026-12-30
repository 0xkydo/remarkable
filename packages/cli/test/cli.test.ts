import { afterAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const distBuilt = existsSync(cliPath);
const homes: string[] = [];

const run = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, [cliPath, ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1;
      resolve({ code, stdout, stderr });
    });
  });

const freshHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), "remarkable-cli-"));
  homes.push(home);
  return home;
};

afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!distBuilt)("cli", () => {
  it("seeds a fixture, lists JSON and reports warm sync in one request", async () => {
    const home = freshHome();
    const seeded = await run(["fixture", "seed", "--demo", "--json", "--home", home]);
    expect(seeded.code).toBe(0);
    const list = await run(["list", "--json", "--home", home], { REMARKABLE_FIXTURE_DEVICE_AUTOSYNC: "0" });
    expect(list.code).toBe(0);
    const parsed = JSON.parse(list.stdout) as { ok: boolean; counts: { shown: number }; library: { items: { id: string; kind: string }[] } };
    expect(parsed.counts.shown).toBe(8);
    const sync = await run(["sync", "--json", "--home", home]);
    expect(sync.code).toBe(0);
    const syncBody = JSON.parse(sync.stdout) as { outcome: { changed: boolean; requests: number } };
    expect(syncBody.outcome.changed).toBe(false);
    expect(syncBody.outcome.requests).toBe(1);
  });

  it("sends a PDF to the cloud and exits 0 with a JSON envelope", async () => {
    const home = freshHome();
    await run(["fixture", "seed", "--demo", "--json", "--home", home]);
    await run(["sync", "--json", "--home", home]);
    const pdfPath = join(home, "incoming.pdf");
    const { buildTextPdf } = (await import("@remarkable/protocol")) as typeof import("@remarkable/protocol");
    writeFileSync(pdfPath, buildTextPdf({ title: "CLI paper", pages: [{ heading: "CLI paper", lines: ["hello"] }] }));
    const sent = await run(["send", pdfPath, "--folder", "Papers", "--wait", "cloud", "--json", "--home", home]);
    expect(sent.code).toBe(0);
    const body = JSON.parse(sent.stdout) as { ok: boolean; op: { level: string; evidence: { strictDeviceProof: boolean } }; docId: string };
    expect(body.ok).toBe(true);
    expect(body.op.level).toBe("cloud-visible");
    expect(body.op.evidence.strictDeviceProof).toBe(false);

    const opened = await run(["open", body.docId, "--json", "--home", home]);
    expect(opened.code).toBe(0);
    const openedBody = JSON.parse(opened.stdout) as { pdf: { cached: boolean; bytes: number } };
    expect(openedBody.pdf.bytes).toBeGreaterThan(500);

    const again = await run(["open", body.docId, "--json", "--home", home]);
    expect((JSON.parse(again.stdout) as { pdf: { cached: boolean } }).pdf.cached).toBe(true);
  });

  it("exits 2 while a wait target is still pending", async () => {
    const home = freshHome();
    await run(["fixture", "seed", "--demo", "--json", "--home", home]);
    await run(["sync", "--json", "--home", home]);
    const pdfPath = join(home, "pending.pdf");
    const { buildTextPdf } = (await import("@remarkable/protocol")) as typeof import("@remarkable/protocol");
    writeFileSync(pdfPath, buildTextPdf({ title: "Pending paper", pages: [{ heading: "Pending", lines: ["waiting"] }] }));
    const sent = await run(["send", pdfPath, "--wait", "device", "--timeout", "400", "--json", "--home", home], { REMARKABLE_FIXTURE_DEVICE_AUTOSYNC: "0" });
    expect(sent.code).toBe(2);
    const body = JSON.parse(sent.stdout) as { code: string; pending: boolean; op: { level: string } };
    expect(body.code).toBe("PENDING");
    expect(body.pending).toBe(true);
    expect(body.op.level).toBe("waiting-for-device");
  });

  it("reports usage errors with exit 3 and unknown folders as errors", async () => {
    const home = freshHome();
    await run(["fixture", "seed", "--demo", "--json", "--home", home]);
    const usage = await run(["nonsense-command", "--home", home]);
    expect(usage.code).toBe(3);
    const missingFolder = await run(["send", join(home, "missing.pdf"), "--folder", "Nowhere", "--home", home]);
    expect(missingFolder.code).toBe(1);
    expect(missingFolder.stderr).toContain("FOLDER_NOT_FOUND");
  });
});
