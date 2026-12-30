import { describe, expect, it } from "vitest";
import {
  RootPointerParseError,
  UnsupportedIndexVersionError,
  buildTextPdf,
  countPdfPages,
  crc32c,
  findEntry,
  parseContent,
  parseIndex,
  parseMetadata,
  parseNotification,
  parseRootPointer,
  serializeIndexV3,
  serializeItemIndex,
  serializeRootIndex,
  sha256,
  upsertEntry,
} from "../src/index.js";

const h = (seed: string): string => sha256(seed);

describe("index codec", () => {
  it("reads a schema 3 index with a collection type and keeps unreadable lines", () => {
    const raw = `3\n${h("a")}:80000000:doc-1:4:300\nnot-a-record\n${h("b")}:0:doc-2:0:12\n`;
    const parsed = parseIndex(raw);
    expect(parsed.schemaVersion).toBe(3);
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]).toMatchObject({ type: 80000000, id: "doc-1", subfiles: 4, size: 300 });
    expect(parsed.unknownLines).toEqual(["not-a-record"]);
    expect(parsed.rawHash).toBe(sha256(raw));
  });

  it("reads a schema 4 info line and validates the count", () => {
    const raw = `4\n0:.:1:12\n${h("a")}:0:doc-1:0:12\n`;
    const parsed = parseIndex(raw);
    expect(parsed.schemaVersion).toBe(4);
    expect(parsed.owner).toBe(".");
    expect(parsed.declaredCount).toBe(1);
    expect(parsed.declaredSize).toBe(12);
    expect(parsed.entries).toHaveLength(1);
  });

  it("refuses an unknown schema version instead of guessing", () => {
    expect(() => parseIndex(`5\n0:.:0:0\n`)).toThrow(UnsupportedIndexVersionError);
    expect(() => parseIndex(`5\n0:.:0:0\n`, { strictVersion: false })).not.toThrow();
  });

  it("serializes schema 4 canonically: sorted ids, type 0, owner line, hash over bytes", () => {
    const entries = [
      { hash: h("z"), type: 0 as const, id: "zzz", subfiles: 1, size: 10 },
      { hash: h("a"), type: 0 as const, id: "aaa", subfiles: 2, size: 20 },
    ];
    const first = serializeRootIndex(entries);
    const second = serializeRootIndex([...entries].reverse());
    expect(first.hash).toBe(second.hash);
    const text = Buffer.from(first.bytes).toString("utf8");
    expect(text.startsWith("4\n0:.:2:30\n")).toBe(true);
    expect(text.indexOf("aaa")).toBeLessThan(text.indexOf("zzz"));
    expect(text).toContain(`${h("a")}:0:aaa:2:20`);
    expect(first.hash).toBe(sha256(first.bytes));
  });

  it("gives a schema 3 index a hash over concatenated child hashes", () => {
    const entries = [
      { hash: h("a"), type: 80000000 as const, id: "a", subfiles: 0, size: 1 },
      { hash: h("b"), type: 0 as const, id: "b", subfiles: 0, size: 2 },
    ];
    const v3 = serializeIndexV3(entries);
    const expected = sha256(Buffer.concat([Buffer.from(h("a"), "hex"), Buffer.from(h("b"), "hex")]));
    expect(v3.hash).toBe(expected);
    const parsed = parseIndex(Buffer.from(v3.bytes).toString("utf8"));
    expect(parsed.entries.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("round-trips an item index and updates an entry by id", () => {
    const docId = "11111111-1111-4111-8111-111111111111";
    const index = serializeItemIndex(docId, [
      { hash: h("meta"), type: 0, id: `${docId}.metadata`, subfiles: 0, size: 5 },
      { hash: h("pdf"), type: 0, id: `${docId}.pdf`, subfiles: 0, size: 900 },
    ]);
    const parsed = parseIndex(Buffer.from(index.bytes).toString("utf8"));
    expect(parsed.owner).toBe(docId);
    expect(findEntry(parsed.entries, `${docId}.pdf`)?.hash).toBe(h("pdf"));
    const next = upsertEntry(parsed.entries, { hash: h("pdf2"), type: 0, id: `${docId}.pdf`, subfiles: 0, size: 901 });
    expect(next).toHaveLength(2);
    expect(findEntry(next, `${docId}.pdf`)?.size).toBe(901);
  });
});

describe("root pointer", () => {
  it("keeps advisory fields it does not interpret", () => {
    const pointer = parseRootPointer({ hash: "", generation: 0, schemaVersion: 3, missingHashes: ["abc"], maxNetworkJobs: 4, futureFlag: true });
    expect(pointer.hash).toBe("");
    expect(pointer.generation).toBe(0);
    expect(pointer.missingHashes).toEqual(["abc"]);
    expect(pointer.unknown).toEqual({ futureFlag: true });
  });

  it("rejects a malformed hash and a negative generation", () => {
    expect(() => parseRootPointer({ hash: "nothex", generation: 1 })).toThrow(RootPointerParseError);
    expect(() => parseRootPointer({ hash: "", generation: -1 })).toThrow(RootPointerParseError);
    expect(() => parseRootPointer({ generation: 1 })).not.toThrow();
  });
});

describe("metadata tolerance", () => {
  it("parses optional fields, unknown keys and second-resolution timestamps", () => {
    const metadata = parseMetadata(JSON.stringify({ visibleName: "Paper", parent: "", type: "DocumentType", lastModified: "1700000000", futureField: { a: 1 } }));
    expect(metadata.visibleName).toBe("Paper");
    expect(metadata.lastModified).toBe(1_700_000_000_000);
    expect(metadata.unknown).toEqual({ futureField: { a: 1 } });
    expect(metadata.deleted).toBe(false);
  });

  it("survives a non-JSON metadata blob", () => {
    const metadata = parseMetadata("not json");
    expect(metadata.visibleName).toBe("");
    expect(metadata.deleted).toBe(false);
  });

  it("treats a missing content blob as an empty object", () => {
    const content = parseContent(undefined);
    expect(content.fileType).toBeUndefined();
    expect(content.unknown).toEqual({});
  });
});

describe("notifications", () => {
  it("parses a SyncComplete frame and never claims device proof", () => {
    const frame = JSON.stringify({ message: { attributes: { event: "SyncComplete", sourceDeviceID: "dev-2", sourceDeviceDesc: "Paper Pro", id: "doc-1", generation: 42 } } });
    const event = parseNotification(frame);
    expect(event?.event).toBe("SyncComplete");
    expect(event?.documentId).toBe("doc-1");
    expect(event?.sourceDeviceId).toBe("dev-2");
    expect(event?.fromDevice("dev-1")).toBe(false);
    expect(event?.fromDevice("dev-2")).toBe(true);
  });

  it("ignores frames it cannot read", () => {
    expect(parseNotification("not json")).toBeUndefined();
    expect(parseNotification(JSON.stringify({ message: {} }))).toBeUndefined();
  });
});

describe("pdf fixtures", () => {
  it("writes a real PDF whose pages can be counted", () => {
    const pdf = buildTextPdf({ title: "Sample", pages: [{ heading: "Sample", lines: ["one (two) three"] }, { lines: ["more"] }] });
    expect(Buffer.from(pdf.subarray(0, 5)).toString()).toBe("%PDF-");
    expect(countPdfPages(pdf)).toBe(2);
    expect(Buffer.from(pdf).toString("latin1")).toContain("startxref");
  });

  it("computes CRC32C for the x-goog-hash header", () => {
    expect(crc32c(new TextEncoder().encode("123456789"))).toBe(0xe3069283);
  });
});
