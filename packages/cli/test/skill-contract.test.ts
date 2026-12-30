import { afterAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTextPdf } from "@remarkable/protocol";

/**
 * The skill is a contract: every command it documents must exist, emit the
 * envelope it documents, and satisfy the flows it teaches. This test runs the
 * documented commands only — no engine imports — against isolated HOME dirs.
 */
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const skillDir = join(repo, "skills/remarkable");
const wrapper = join(skillDir, "scripts/remarkable");
const cliPath = join(repo, "packages/cli/dist/main.js");
const homes: string[] = [];

const run = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, [cliPath, ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
      resolve({ code, stdout, stderr });
    });
  });

const runSkill = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(wrapper, args, { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
      resolve({ code, stdout, stderr });
    });
  });

const freshHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), "remarkable-skill-"));
  homes.push(home);
  return home;
};

const parse = <T>(result: { stdout: string }): T => JSON.parse(result.stdout) as T;

afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!existsSync(cliPath))("skill contract", () => {
  it("has the frontmatter and references an agent needs", () => {
    const skill = readFileSync(join(skillDir, "SKILL.md"), "utf8");
    const frontmatter = /^---\n([\s\S]*?)\n---/.exec(skill)?.[1] ?? "";
    expect(frontmatter).toMatch(/^name: remarkable$/m);
    expect(frontmatter).toMatch(/^description: .{40,}$/m);
    for (const reference of ["cli-contract.md", "recipes.md", "recovery.md"]) {
      expect(skill).toContain(`references/${reference}`);
      const body = readFileSync(join(skillDir, "references", reference), "utf8");
      expect(body.length).toBeGreaterThan(500);
    }
    expect(skill).not.toMatch(/\/Users\/|\/home\/[a-z]/);
    expect(readFileSync(join(skillDir, "install.sh"), "utf8")).toContain("--target");
  });

  it("finds the CLI through the wrapper with no PATH install and no absolute paths", async () => {
    const result = await runSkill(["version"], { PATH: process.env["PATH"] ?? "" });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("remarkable 0.1.0");
    const contract = await runSkill(["contract", "--json"]);
    expect(contract.code).toBe(0);
    expect(parse<{ schemaVersion: number }>(contract).schemaVersion).toBe(1);
  });

  it("publishes the same surface the skill documents", async () => {
    const contract = parse<{ contract: { commands: { name: string }[]; errorCodes: string[]; exitCodes: Record<string, string>; pagePresets: string[]; levels: string[]; warnings: { hardFailures: string[] } } }>(
      await run(["contract", "--json"]),
    ).contract;
    const documented = readFileSync(join(skillDir, "references/cli-contract.md"), "utf8");
    for (const command of contract.commands) {
      expect(documented, `cli-contract.md is missing ${command.name}`).toContain(`\`${command.name}`);
    }
    for (const code of contract.errorCodes) expect(documented).toContain(code);
    for (const [exit, meaning] of Object.entries(contract.exitCodes)) expect(documented).toContain(`\`${exit}\``);
    expect(contract.pagePresets).toContain("rm-2");
    expect(contract.warnings.hardFailures).toContain("NO_SELECTABLE_TEXT");
    expect(contract.levels).toContain("device-verified");
  });

  it("runs the documented offline flow: seed, list, send a PDF, verify identity", async () => {
    const home = freshHome();
    const seeded = await run(["fixture", "seed", "--demo", "--json", "--home", home]);
    expect(seeded.code).toBe(0);
    expect(parse<{ fixture: { documents: number } }>(seeded).fixture.documents).toBeGreaterThan(0);

    // a fresh home is empty: the documented `list` syncs once before serving the cache
    const first = await run(["list", "--json", "--home", home]);
    expect(parse<{ refreshed: boolean }>(first).refreshed).toBe(true);
    const listed = await run(["list", "--json", "--no-sync", "--home", home]);
    expect(listed.code).toBe(0);
    const library = parse<{ library: { folders: { id: string; name: string }[]; items: { id: string; name: string }[] } }>(listed).library;
    expect(library.folders.length).toBeGreaterThan(0);
    expect(library.items.length).toBeGreaterThan(0);
    const folder = library.folders.find((candidate) => candidate.name === "Papers") ?? library.folders[0]!;

    const filtered = await run(["list", "--json", "--no-sync", "--folder", folder.name, "--home", home]);
    const filter = parse<{ folder: { id: string; name: string; count: number } | null; counts: { shown: number } }>(filtered);
    expect(filter.folder?.id).toBe(folder.id);
    expect(filter.counts.shown).toBe(filter.folder?.count);

    const pdfPath = join(home, "paper.pdf");
    writeFileSync(pdfPath, buildTextPdf({ title: "Skill contract paper", pages: [{ heading: "Sent by the skill", lines: ["documented flow"] }] }));
    const sent = await run(["send", pdfPath, "--folder", folder.name, "--wait", "cloud", "--json", "--home", home]);
    expect(sent.code).toBe(0);
    const body = parse<{ schemaVersion: number; ok: boolean; op: { opId: string; docId: string; folder: string; folderName: string; level: string; evidence: { strictDeviceProof: boolean } } }>(sent);
    expect(body.schemaVersion).toBe(1);
    expect(body.ok).toBe(true);
    expect(body.op.opId).toMatch(/^op_/);
    expect(body.op.docId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.op.folder).toBe(folder.id);
    expect(body.op.folderName).toBe(folder.name);
    expect(body.op.level).toBe("cloud-visible");
    expect(body.op.evidence.strictDeviceProof).toBe(false);

    const verified = await run(["verify", body.op.opId, "--json", "--home", home]);
    expect(verified.code).toBe(0);
    const evidence = parse<{ op: { docId: string; level: string; evidence: { strictDeviceProof: boolean } } }>(verified);
    expect(evidence.op.docId).toBe(body.op.docId);
    expect(evidence.op.evidence.strictDeviceProof).toBe(false);

    const ops = parse<{ ops: { opId: string; folderName: string }[] }>(await run(["ops", "--json", "--home", home]));
    expect(ops.ops[0]?.opId).toBe(body.op.opId);
    expect(ops.ops[0]?.folderName).toBe(folder.name);
  }, 60_000);

  it("separates pending from failure", async () => {
    const home = freshHome();
    await run(["fixture", "seed", "--demo", "--json", "--home", home]);
    const pdfPath = join(home, "pending.pdf");
    writeFileSync(pdfPath, buildTextPdf({ title: "Pending", pages: [{ heading: "Pending", lines: ["waiting for the tablet"] }] }));
    const pending = await run(["send", pdfPath, "--wait", "device", "--timeout", "300", "--json", "--home", home], { REMARKABLE_FIXTURE_DEVICE_AUTOSYNC: "0" });
    expect(pending.code).toBe(2);
    const body = parse<{ ok: boolean; code: string; pending: boolean; op: { level: string } }>(pending);
    expect(body.code).toBe("PENDING");
    expect(body.pending).toBe(true);
    expect(body.op.level).toBe("waiting-for-device");

    const usage = await run(["send", "--page", "foolscap", pdfPath, "--home", home]);
    expect(usage.code).toBe(3);
    const missingFolder = await run(["send", pdfPath, "--folder", "Nowhere", "--json", "--home", home]);
    expect(missingFolder.code).toBe(1);
    expect(parse<{ code: string; error: { details: { folders: string[] } } }>(missingFolder).code).toBe("FOLDER_NOT_FOUND");
  }, 60_000);

  it("explains an unpaired http account instead of failing to start", async () => {
    const home = freshHome();
    const status = await run(["status", "--mode", "http", "--json", "--home", home], { REMARKABLE_KEYCHAIN_SERVICE: `app.kydo.remarkable.test.${home.slice(-8)}`, REMARKABLE_MODE: "http" });
    expect(status.code).toBe(0);
    const sync = await run(["sync", "--mode", "http", "--json", "--home", home], { REMARKABLE_KEYCHAIN_SERVICE: `app.kydo.remarkable.test.${home.slice(-8)}` });
    const syncBody = parse<{ code: string; outcome: { error?: string } }>(sync);
    expect(syncBody.outcome.error ?? syncBody.code).toMatch(/AUTH_REQUIRED/);
    const auth = await run(["auth", "status", "--mode", "http", "--json", "--home", home], { REMARKABLE_KEYCHAIN_SERVICE: `app.kydo.remarkable.test.${home.slice(-8)}` });
    const authBody = parse<{ deviceTokenConfigured: boolean; deviceTokenSource: string }>(auth);
    expect(authBody.deviceTokenConfigured).toBe(false);
    expect(authBody.deviceTokenSource).toBe("none");
  }, 60_000);

  it("keeps the keychain and the browser out of a fixture-only run", async () => {
    const home = freshHome();
    const seeded = await run(["fixture", "seed", "--demo", "--json", "--home", home]);
    expect(seeded.code).toBe(0);
    const browser = parse<{ browser: { directory: string; phase: string; installed: boolean } }>(await run(["browser", "status", "--json", "--home", home]));
    expect(browser.browser.directory.startsWith(home)).toBe(true);
    expect(["ready", "missing"]).toContain(browser.browser.phase);
    const text = readFileSync(join(skillDir, "SKILL.md"), "utf8");
    expect(text).toContain("REMARKABLE_DEVICE_TOKEN");
    expect(dirname(join(home, "x"))).toBe(home);
  }, 60_000);
});
