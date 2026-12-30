#!/usr/bin/env node
/** Minimal PNG writer so the repo carries a deterministic app icon without binary tooling. */
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const size = 1024;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "apps/desktop/src-tauri/icons");
mkdirSync(out, { recursive: true });

const rgba = Buffer.alloc(size * size * 4);
const set = (x, y, r, g, b, a = 255) => {
  const offset = (y * size + x) * 4;
  rgba[offset] = r;
  rgba[offset + 1] = g;
  rgba[offset + 2] = b;
  rgba[offset + 3] = a;
};

const radius = size * 0.22;
for (let y = 0; y < size; y++) {
  for (let x = 0; x < size; x++) {
    const left = x < radius ? radius - x : 0;
    const right = x > size - radius ? x - (size - radius) : 0;
    const top = y < radius ? radius - y : 0;
    const bottom = y > size - radius ? y - (size - radius) : 0;
    const outside = Math.hypot(Math.max(left, right), Math.max(top, bottom));
    if (outside > radius) continue;
    const gradient = y / size;
    set(x, y, Math.round(18 + gradient * 10), Math.round(24 + gradient * 12), Math.round(32 + gradient * 14));
  }
}

const cell = size / 12;
const drawBar = (x, y, width, height, r, g, b) => {
  for (let py = Math.round(y); py < Math.round(y + height); py++) {
    for (let px = Math.round(x); px < Math.round(x + width); px++) {
      if (px >= 0 && px < size && py >= 0 && py < size) set(px, py, r, g, b);
    }
  }
};
const aqua = [79, 209, 197];
const slate = [60, 76, 92];
drawBar(cell * 3, cell * 3.2, cell * 0.9, cell * 5.6, ...slate);
drawBar(cell * 4.4, cell * 3.2, cell * 4.2, cell * 0.9, ...aqua);
drawBar(cell * 4.4, cell * 5.3, cell * 3.4, cell * 0.8, ...slate);
drawBar(cell * 4.4, cell * 7.0, cell * 4.6, cell * 0.8, ...slate);
drawBar(cell * 4.4, cell * 8.7, cell * 2.6, cell * 0.8, ...slate);

const raw = Buffer.alloc((size * 4 + 1) * size);
for (let y = 0; y < size; y++) {
  raw[y * (size * 4 + 1)] = 0;
  rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
}

const chunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, crcBuffer]);
};

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(size, 0);
ihdr.writeUInt32BE(size, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
writeFileSync(join(out, "icon.png"), png);
process.stdout.write(`wrote ${join(out, "icon.png")} (${png.length} bytes)\n`);
