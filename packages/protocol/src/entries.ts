import { isHash, sha256, type Hash } from "./hash.js";
import { UnsupportedIndexVersionError } from "./errors.js";

/** 80000000 marks a collection in schema 3; schema 4 writes 0 on every line. */
export type EntryType = 0 | 80000000 | number;

export interface IndexEntry {
  hash: Hash;
  type: EntryType;
  /** `root` (only inside a root index record list) or a document UUID. */
  id: string;
  /** logical blob names inside this entry's index, only meaningful for collections */
  subfiles: number;
  size: number;
}

export interface ParsedIndex {
  schemaVersion: 3 | 4;
  /** schema 4 only: "." for the root index, the document UUID for an item index. */
  owner?: string;
  declaredCount?: number;
  declaredSize?: number;
  entries: IndexEntry[];
  /** lines that could not be read as records; retained so forward-compat is visible */
  unknownLines: string[];
  /** the raw text as received, for evidence and snapshot fidelity */
  raw: string;
  /** recomputed hash over the bytes as received */
  rawHash: Hash;
}

export interface ParseIndexOptions {
  /** refuse anything that is not schema 3/4 (default) instead of guessing */
  strictVersion?: boolean;
}

/**
 * Tolerant index reader.
 *
 * Production has changed index writing more than once (schema-4 canonical
 * ordering, the root owner line, the 80000000 -> 0 type flip), so a client that
 * refuses anything unfamiliar loses the whole library. This parser keeps the
 * version gate, reads records it understands, and preserves lines it does not
 * as `unknownLines` instead of failing the read.
 */
export function parseIndex(raw: string, options: ParseIndexOptions = {}): ParsedIndex {
  const strictVersion = options.strictVersion ?? true;
  const text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const lines = text.split("\n");
  const version = (lines.shift() ?? "").trim();
  const rawHash = sha256(raw);

  if (version !== "3" && version !== "4") {
    if (strictVersion) throw new UnsupportedIndexVersionError(version);
    return { schemaVersion: 4, entries: [], unknownLines: [version, ...lines], raw, rawHash };
  }
  const schemaVersion = Number(version) as 3 | 4;

  let owner: string | undefined;
  let declaredCount: number | undefined;
  let declaredSize: number | undefined;

  if (schemaVersion === 4) {
    const info = lines.shift();
    if (info === undefined) {
      throw new UnsupportedIndexVersionError("4 (missing info line)");
    }
    const [lead, id, count, size] = info.split(":");
    if (lead !== "0" || id === undefined) {
      throw new UnsupportedIndexVersionError(`4 (bad info line '${info}')`);
    }
    owner = id;
    declaredCount = count === undefined ? undefined : Number(count);
    declaredSize = size === undefined ? undefined : Number(size);
  }

  const entries: IndexEntry[] = [];
  const unknownLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const parts = trimmed.split(":");
    if (parts.length < 5) {
      unknownLines.push(line);
      continue;
    }
    const [hash, typeRaw, id, subfilesRaw, sizeRaw] = parts as [string, string, string, string, string];
    const size = Number(sizeRaw);
    const subfiles = Number(subfilesRaw);
    if (!isHash(hash) || id === undefined || !Number.isFinite(size) || !Number.isFinite(subfiles)) {
      unknownLines.push(line);
      continue;
    }
    const type = typeRaw === "0" ? 0 : typeRaw === "80000000" ? 80000000 : Number(typeRaw);
    if (!Number.isFinite(type)) {
      unknownLines.push(line);
      continue;
    }
    entries.push({ hash, type, id, subfiles, size });
  }

  return {
    schemaVersion,
    ...(owner === undefined ? {} : { owner }),
    ...(declaredCount === undefined ? {} : { declaredCount }),
    ...(declaredSize === undefined ? {} : { declaredSize }),
    entries,
    unknownLines,
    raw,
    rawHash,
  };
}

function sortEntries(entries: readonly IndexEntry[]): IndexEntry[] {
  return [...entries].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Canonical schema-4 index bytes: version line, `0:<owner>:<count>:<summed size>`,
 * then records sorted by document id, every line type 0. The blob hash is the
 * SHA-256 of these exact bytes (unlike schema 3, which hashes the concatenated
 * binary child hashes so a reordering cannot change it).
 */
export function serializeIndexV4(owner: string, entries: readonly IndexEntry[]): { bytes: Uint8Array; hash: Hash } {
  const sorted = sortEntries(entries);
  const totalSize = sorted.reduce((acc, entry) => acc + entry.size, 0);
  const records: string[] = ["4\n", `0:${owner}:${sorted.length}:${totalSize}\n`];
  for (const entry of sorted) {
    records.push(`${entry.hash}:0:${entry.id}:${entry.subfiles}:${entry.size}\n`);
  }
  const bytes = new TextEncoder().encode(records.join(""));
  return { bytes, hash: sha256(bytes) };
}

/** Schema-3 index bytes and its content hash (sha256 over concatenated child hashes). */
export function serializeIndexV3(entries: readonly IndexEntry[]): { bytes: Uint8Array; hash: Hash } {
  const sorted = sortEntries(entries);
  const records: string[] = ["3\n"];
  for (const entry of sorted) {
    records.push(`${entry.hash}:${entry.type}:${entry.id}:${entry.subfiles}:${entry.size}\n`);
  }
  const bytes = new TextEncoder().encode(records.join(""));
  const childHashes = Buffer.concat(sorted.map((entry) => Buffer.from(entry.hash, "hex")));
  return { bytes, hash: sha256(childHashes) };
}

/** Root index owner is always "."; item indexes are owned by their document UUID. */
export function serializeRootIndex(entries: readonly IndexEntry[]): { bytes: Uint8Array; hash: Hash } {
  return serializeIndexV4(".", entries);
}

export function serializeItemIndex(documentId: string, entries: readonly IndexEntry[]): { bytes: Uint8Array; hash: Hash } {
  return serializeIndexV4(documentId, entries);
}

export function upsertEntry(entries: readonly IndexEntry[], entry: IndexEntry): IndexEntry[] {
  const next = entries.filter((existing) => existing.id !== entry.id);
  next.push(entry);
  return next;
}

export function findEntry(entries: readonly IndexEntry[], id: string): IndexEntry | undefined {
  return entries.find((entry) => entry.id === id);
}

export function rootIndexFileName(): string {
  return "root.docSchema";
}

export function itemIndexFileName(documentId: string): string {
  return `${documentId}.docSchema`;
}
