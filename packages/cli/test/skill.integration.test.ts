import { afterAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The documented HTML flow, with the real converter. Needs Chromium: uses the app
 * browser if it exists, a Playwright cache next, and downloads one when
 * REMARKABLE_SKILL_BOOTSTRAP_BROWSER=1 (the "explicitly bootstrapped" path in the
 * skill). Excluded from the fast suite.
 */
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const cliPath = join(repo, "packages/cli/dist/main.js");
const fixtures = join(repo, "packages/convert/fixtures");
const homes: string[] = [];
const servers: Array<() => void> = [];

const run = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, [cliPath, ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1;
      resolve({ code, stdout, stderr });
    });
  });

const parse = <T>(result: { stdout: string }): T => JSON.parse(result.stdout) as T;
const freshHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), "remarkable-skill-html-"));
  homes.push(home);
  return home;
};

afterAll(() => {
  for (const close of servers) close();
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

async function serveFixtures(): Promise<string> {
  const server = createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
    try {
      const body = require("node:fs").readFileSync(join(fixtures, pathname.replace(/^\/+/, ""))) as Buffer;
      response.writeHead(200, { "content-type": pathname.endsWith(".css") ? "text/css" : pathname.endsWith(".png") ? "image/png" : "text/html; charset=utf-8" });
      response.end(body);
    } catch {
      response.writeHead(404, { "content-type": "text/html" });
      response.end("<html><body>not found</body></html>");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

describe.skipIf(!existsSync(cliPath))("skill HTML flow (real Chromium)", () => {
  it("converts a URL into warnings, sends it with provenance, and refuses an image-only page", async () => {
    const home = freshHome();
    const browser = parse<{ browser: { installed: boolean; phase: string } }>(await run(["browser", "status", "--json", "--home", home]));
    if (!browser.browser.installed) {
      if (process.env["REMARKABLE_SKILL_BOOTSTRAP_BROWSER"] !== "1") {
        process.stdout.write("\n  skipped: no browser installed (set REMARKABLE_SKILL_BOOTSTRAP_BROWSER=1 to download)\n");
        return;
      }
      const installed = await run(["browser", "install", "--json", "--home", home]);
      expect(installed.code).toBe(0);
      expect(parse<{ browser: { installed: boolean } }>(installed).browser.installed).toBe(true);
    }

    const origin = await serveFixtures();
    await run(["fixture", "seed", "--demo", "--json", "--home", home]);

    // 1. convert a broken page: warnings are reported, nothing is sent
    const converted = await run(["convert", `${origin}/broken.html`, "--out", join(home, "broken.pdf"), "--json", "--home", home]);
    expect(converted.code).toBe(0);
    const convertedBody = parse<{ pages: number; warnings: { code: string; severity: string }[]; provenance: { settings: { page: { preset: string } } } }>(converted);
    expect(convertedBody.pages).toBeGreaterThanOrEqual(2);
    const codes = convertedBody.warnings.map((warning) => warning.code);
    for (const expected of ["HORIZONTAL_OVERFLOW", "CLIPPED_CONTENT", "IFRAME"]) expect(codes).toContain(expected);
    expect(convertedBody.provenance.settings.page.preset).toBe("rm-2");

    // 2. send a real article: an operation exists, provenance is attached
    const sent = await run(["send", `${origin}/article.html`, "--folder", "Papers", "--wait", "cloud", "--json", "--home", home]);
    expect(sent.code).toBe(0);
    const sentBody = parse<{ op: { opId: string; docId: string; folderName: string; level: string; conversion: { converter: string; warnings: unknown[] } | null }; warnings: unknown[] }>(sent);
    expect(sentBody.op.level).toBe("cloud-visible");
    expect(sentBody.op.folderName).toBe("Papers");
    expect(sentBody.op.conversion?.converter).toBe("playwright-chromium");
    expect(Array.isArray(sentBody.warnings)).toBe(true);

    const verified = parse<{ op: { docId: string } }>(await run(["verify", sentBody.op.opId, "--json", "--home", home]));
    expect(verified.op.docId).toBe(sentBody.op.docId);

    // 3. an image-only page is a hard failure with no operation
    const before = parse<{ ops: unknown[] }>(await run(["ops", "--json", "--home", home])).ops.length;
    const imageDir = join(home, "scan");
    mkdirSync(imageDir, { recursive: true });
    writeFileSync(join(imageDir, "scan.png"), Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex"));
    const scan = join(imageDir, "scan.html");
    writeFileSync(scan, '<html><head><title>Scan</title></head><body style="margin:0"><img src="scan.png" width="600" height="800"></body></html>');
    const refused = await run(["send", scan, "--json", "--home", home]);
    expect(refused.code).toBe(1);
    const refusedBody = parse<{ code: string; error: { details: { code?: string } } }>(refused);
    expect(refusedBody.code).toBe("CONVERTER_FAILED");
    expect(refusedBody.error.details.code).toBe("NO_SELECTABLE_TEXT");
    const after = parse<{ ops: unknown[] }>(await run(["ops", "--json", "--home", home])).ops.length;
    expect(after).toBe(before);
  }, 300_000);
});
