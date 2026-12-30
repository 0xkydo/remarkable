import { createHash, randomUUID } from "node:crypto";

export type Hash = string;

const HASH_RE = /^[0-9a-f]{64}$/;

export function isHash(value: unknown): value is Hash {
  return typeof value === "string" && HASH_RE.test(value);
}

export function sha256(bytes: Uint8Array | string): Hash {
  const h = createHash("sha256");
  h.update(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes));
  return h.digest("hex");
}

export function newDocumentId(): string {
  return randomUUID();
}

const CRC32C_POLY = 0x82f63b78;
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ CRC32C_POLY : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

/** CRC32C (Castagnoli), the checksum the blob PUT carries in x-goog-hash. */
export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32cBase64(bytes: Uint8Array): string {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(crc32c(bytes), 0);
  return buf.toString("base64");
}
