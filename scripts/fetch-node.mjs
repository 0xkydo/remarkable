#!/usr/bin/env node
/**
 * Puts the Node runtime the desktop app spawns into Resources/engine/node.
 *
 * The release build must not depend on the user having Node installed, and the
 * runtime must match the one the engine bundle was built and tested with, so the
 * version and the tarball's SHA-256 are pinned here. Downloads are cached
 * outside the repo; a cache hit is verified again before it is used.
 *
 * Only the macOS arm64 runtime is produced today. Other platforms are a
 * deliberate later step (universal binary, or a per-architecture build matrix).
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const NODE_VERSION = "26.15.1";
export const NODE_TARGET = "darwin-arm64";
export const NODE_SHA256 = "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const destination = join(root, "apps/desktop/resources/engine/node");
const cacheDir = process.env["REMARKABLE_NODE_CACHE"] ?? join(homedir(), ".capy/work/toolchain/node-cache");
const tarball = join(cacheDir, `node-v${NODE_VERSION}-${NODE_TARGET}.tar.gz`);
const url = `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-${NODE_TARGET}.tar.gz`;
const stampPath = join(cacheDir, "node-stamp.json");

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function download(target) {
  mkdirSync(cacheDir, { recursive: true });
  process.stdout.write(`downloading node v${NODE_VERSION} (${NODE_TARGET})…\n`);
  const response = await fetch(url);
  if (!response.ok || response.body === null) throw new Error(`node download failed: HTTP ${response.status}`);
  await pipeline(response.body, createWriteStream(target));
}

/** Extracts only `bin/node` from the tarball, never the npm tree. */
function extractNode(archive, target) {
  const staging = join(cacheDir, "extract");
  mkdirSync(staging, { recursive: true });
  execFileSync("tar", ["-xzf", archive, "-C", staging, `node-v${NODE_VERSION}-${NODE_TARGET}/bin/node`], { stdio: "inherit" });
  const extracted = join(staging, `node-v${NODE_VERSION}-${NODE_TARGET}`, "bin", "node");
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(extracted, target);
  chmodSync(target, 0o755);
}

async function main() {
  if (process.argv.includes("--verify") && existsSync(destination)) {
    const version = execFileSync(destination, ["--version"], { encoding: "utf8" }).trim();
    process.stdout.write(`bundled node ${version}\n`);
    return;
  }
  if (!existsSync(tarball)) await download(tarball);
  const actual = sha256(tarball);
  if (actual !== NODE_SHA256) {
    throw new Error(`node tarball checksum mismatch\n  expected ${NODE_SHA256}\n  actual   ${actual}\n  remove ${tarball} and retry`);
  }
  const stamp = existsSync(stampPath) ? JSON.parse(readFileSync(stampPath, "utf8")) : {};
  const fresh = existsSync(destination) && statSync(destination).size > 0 && stamp.installed === NODE_SHA256;
  if (!fresh) {
    extractNode(tarball, destination);
    mkdirSync(cacheDir, { recursive: true });
    (await import("node:fs")).writeFileSync(stampPath, JSON.stringify({ installed: NODE_SHA256, version: NODE_VERSION }, null, 2));
  }
  const version = execFileSync(destination, ["--version"], { encoding: "utf8" }).trim();
  process.stdout.write(`bundled node ${version} → ${destination}\n`);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
