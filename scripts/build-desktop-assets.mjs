#!/usr/bin/env node
/**
 * Builds the two artefacts the macOS shell needs:
 *
 *  1. packages/app/dist         — the production WebView bundle
 *  2. resources/engine/engine.mjs — a single-file Node bundle of the engine + CLI
 *
 * The shell spawns the second one as a child process on a free loopback port.
 * A release build can later swap that child for a SEA/bundled Node binary
 * without touching the engine or the UI (docs/setup.md explains the options).
 */
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "apps/desktop/resources/engine");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
// the generated contents are ignored, but the directory itself stays in git so
// `cargo check` can resolve the resource mapping on a clean checkout
writeFileSync(join(outDir, ".gitkeep"), "");

await build({
  entryPoints: [join(root, "packages/cli/src/main.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: join(outDir, "engine.mjs"),
  packages: "bundle",
  external: ["node:*", "playwright", "playwright-core", "@remarkable/convert"],
  legalComments: "none",
  banner: {
    js: "import { createRequire as __remarkableCreateRequire } from 'node:module';\nconst require = __remarkableCreateRequire(import.meta.url);",
  },
});

execFileSync(process.execPath, [join(root, "scripts/bundle-engine-deps.mjs")], { stdio: "inherit" });
execFileSync(process.execPath, [join(root, "scripts/fetch-node.mjs")], { stdio: "inherit" });
execFileSync(join(root, "node_modules/.bin/vite"), ["build"], { cwd: join(root, "packages/app"), stdio: "inherit", env: process.env });
process.stdout.write(`engine bundle and web bundle written\n`);
