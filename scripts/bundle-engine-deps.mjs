#!/usr/bin/env node
/**
 * Copies the runtime dependencies the engine bundle loads lazily (Playwright and
 * its core, pdf-lib, pdfjs-dist) next to engine.mjs, so the desktop app can
 * import them without a node_modules of its own.
 *
 * ESM resolution looks in `<bundle dir>/node_modules` first, which is why the
 * copy lives beside the bundle instead of in a global NODE_PATH. Only the JS
 * packages are copied: Chromium itself comes from the user's Playwright cache
 * (`pnpm exec playwright install chromium`) and is not vendored.
 */
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const convertDir = join(root, "packages/convert");
const dest = join(root, "apps/desktop/resources/engine/node_modules");

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

function resolvePackage(name, fromDir) {
  const requireFrom = createRequire(join(fromDir, "package.json"));
  try {
    let dir = dirname(requireFrom.resolve(`${name}/package.json`));
    return { dir, manifest: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) };
  } catch {
    // package.json may not be exported; resolve the entry point and walk up
  }
  try {
    let dir = dirname(requireFrom.resolve(name));
    while (dir !== dirname(dir)) {
      const candidate = join(dir, "package.json");
      if (existsSync(candidate)) {
        const manifest = JSON.parse(readFileSync(candidate, "utf8"));
        if (manifest.name === name) return { dir, manifest };
      }
      dir = dirname(dir);
    }
  } catch {
    return null;
  }
  return null;
}

const seen = new Set();
const queue = [{ name: "@remarkable/convert", fromDir: convertDir }, { name: "playwright", fromDir: convertDir }, { name: "pdf-lib", fromDir: convertDir }, { name: "pdfjs-dist", fromDir: convertDir }];

while (queue.length > 0) {
  const entry = queue.shift();
  if (entry === undefined) continue;
  const { name } = entry;
  if (seen.has(name)) continue;
  seen.add(name);
  const resolved = resolvePackage(name, entry.fromDir) ?? resolvePackage(name, root) ?? resolvePackage(name, convertDir);
  if (resolved === null) {
    process.stderr.write(`warning: could not resolve ${name}\n`);
    continue;
  }
  cpSync(resolved.dir, join(dest, name), { recursive: true, dereference: true });
  for (const dependency of Object.keys({ ...(resolved.manifest.dependencies ?? {}), ...(resolved.manifest.optionalDependencies ?? {}) })) {
    if (!seen.has(dependency)) queue.push({ name: dependency, fromDir: resolved.dir });
  }
}

const required = ["@remarkable/convert", "playwright", "playwright-core", "pdf-lib", "pdfjs-dist"];
for (const name of required) {
  if (!existsSync(join(dest, name, "package.json"))) process.stderr.write(`warning: ${name} was not copied; HTML conversion may fail in the bundled app\n`);
}
process.stdout.write(`engine runtime dependencies copied (${seen.size} packages)\n`);
