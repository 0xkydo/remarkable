import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFolderBlobs,
  buildPdfDocumentBlobs,
  buildTextPdf,
  newDocumentId,
  parseIndex,
  serializeItemIndex,
  serializeRootIndex,
  sha256,
  type IndexEntry,
} from "@remarkable/protocol";
import { createEngine, seedDemoLibrary, type Engine } from "../src/index.js";
import { TrivialHtmlConverter } from "../src/converter/trivial-html.js";
import type { HtmlConverter } from "../src/converter/types.js";
import { FixtureCloud } from "../src/transport/fixture.js";

const created: string[] = [];

export function tempDir(prefix = "remarkable-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function writeBlob(dir: string, bytes: Uint8Array): string {
  const hash = sha256(bytes);
  const path = join(dir, "blobs", hash.slice(0, 2), hash);
  const { mkdirSync } = require("node:fs") as typeof import("node:fs");
  mkdirSync(join(dir, "blobs", hash.slice(0, 2)), { recursive: true });
  writeFileSync(path, bytes);
  return hash;
}

export interface CloudDocInput {
  cloudDir: string;
  name: string;
  parent?: string;
  metadataExtra?: Record<string, unknown>;
  contentExtra?: Record<string, unknown>;
  metadataRaw?: string;
  withPdf?: boolean;
  skipMetadataBlob?: boolean;
}

/** Write one document (and a new root) straight into the fake cloud. */
export function writeCloudDocument(input: CloudDocInput): { documentId: string; rootHash: string } {
  const cloudPath = join(input.cloudDir, "cloud.json");
  const cloud = JSON.parse(readFileSync(cloudPath, "utf8")) as { generation: number; rootHash: string; schemaVersion: number; appDeviceId: string; accountId: string };
  const rootBytes = cloud.rootHash === "" ? new Uint8Array() : readFileSync(join(input.cloudDir, "blobs", cloud.rootHash.slice(0, 2), cloud.rootHash));
  const entries = cloud.rootHash === "" ? [] : parseIndex(rootBytes.toString("utf8")).entries;
  const documentId = newDocumentId();
  const { mkdirSync } = require("node:fs") as typeof import("node:fs");
  mkdirSync(join(input.cloudDir, "device", "pdfs"), { recursive: true });

  const metadata = {
    visibleName: input.name,
    parent: input.parent ?? "",
    type: "DocumentType",
    createdTime: "1700000000000",
    lastModified: "1700000100000",
    ...input.metadataExtra,
  };
  const content = { fileType: "pdf", pageCount: 3, ...input.contentExtra };
  const metadataBytes = new TextEncoder().encode(input.metadataRaw ?? JSON.stringify(metadata));
  const contentBytes = new TextEncoder().encode(JSON.stringify(content));
  const metaHash = writeBlob(input.cloudDir, metadataBytes);
  const contentHash = writeBlob(input.cloudDir, contentBytes);
  const itemEntries: IndexEntry[] = [
    { hash: contentHash, type: 0, id: `${documentId}.content`, subfiles: 0, size: contentBytes.byteLength },
    { hash: metaHash, type: 0, id: `${documentId}.metadata`, subfiles: 0, size: metadataBytes.byteLength },
  ];
  if (input.withPdf !== false) {
    const pdf = buildTextPdf({ title: input.name, pages: [{ heading: input.name, lines: ["body"] }] });
    const pdfHash = writeBlob(input.cloudDir, pdf);
    itemEntries.push({ hash: pdfHash, type: 0, id: `${documentId}.pdf`, subfiles: 0, size: pdf.byteLength });
  }
  const itemIndex = serializeItemIndex(documentId, itemEntries);
  writeBlob(input.cloudDir, itemIndex.bytes);
  const root = serializeRootIndex([...entries, { hash: itemIndex.hash, type: 0, id: documentId, subfiles: itemEntries.length, size: 0 }]);
  writeBlob(input.cloudDir, root.bytes);
  writeFileSync(cloudPath, JSON.stringify({ ...cloud, generation: cloud.generation + 1, rootHash: root.hash }));
  if (input.skipMetadataBlob === true) {
    rmSync(join(input.cloudDir, "blobs", metaHash.slice(0, 2), metaHash), { force: true });
  }
  return { documentId, rootHash: root.hash };
}

export function writeCloudFolder(cloudDir: string, name: string, parent = ""): string {
  const cloudPath = join(cloudDir, "cloud.json");
  const cloud = JSON.parse(readFileSync(cloudPath, "utf8")) as { generation: number; rootHash: string; schemaVersion: number; appDeviceId: string; accountId: string };
  const rootBytes = readFileSync(join(cloudDir, "blobs", cloud.rootHash.slice(0, 2), cloud.rootHash));
  const entries = parseIndex(rootBytes.toString("utf8")).entries;
  const documentId = newDocumentId();
  const blobs = buildFolderBlobs({ visibleName: name, parent, createdTime: Date.now() });
  const metaHash = writeBlob(cloudDir, blobs.metadata);
  const contentHash = writeBlob(cloudDir, blobs.content);
  const itemIndex = serializeItemIndex(documentId, [
    { hash: contentHash, type: 0, id: `${documentId}.content`, subfiles: 0, size: blobs.content.byteLength },
    { hash: metaHash, type: 0, id: `${documentId}.metadata`, subfiles: 0, size: blobs.metadata.byteLength },
  ]);
  writeBlob(cloudDir, itemIndex.bytes);
  const root = serializeRootIndex([...entries, { hash: itemIndex.hash, type: 0, id: documentId, subfiles: 2, size: 0 }]);
  writeBlob(cloudDir, root.bytes);
  writeFileSync(cloudPath, JSON.stringify({ ...cloud, generation: cloud.generation + 1, rootHash: root.hash }));
  return documentId;
}

export function corruptRootBlob(cloudDir: string): void {
  const cloud = JSON.parse(readFileSync(join(cloudDir, "cloud.json"), "utf8")) as { rootHash: string };
  writeFileSync(join(cloudDir, "blobs", cloud.rootHash.slice(0, 2), cloud.rootHash), "corrupted");
}

export interface TestSetup {
  home: string;
  cloudDir: string;
  cloud: FixtureCloud;
  engine: Engine;
  close: () => void;
}

export function setup(options: { corpus?: number; deviceAutoSync?: boolean; pdfFile?: string; converter?: HtmlConverter; home?: string; cloudDir?: string } = {}): TestSetup {
  const home = options.home ?? tempDir();
  const cloudDir = options.cloudDir ?? join(home, "cloud");
  if (options.corpus !== undefined) {
    const { seedFixtureCloud } = require("../src/seed.js") as typeof import("../src/seed.js");
    seedFixtureCloud({ dir: cloudDir, items: options.corpus, folders: 2, pdfDocuments: 2, seed: 3, accountId: "test", schemaVersion: 4 });
  } else {
    seedDemoLibrary({ dir: cloudDir, accountId: "test" });
  }
  const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: options.deviceAutoSync ?? false });
  const engine = createEngine({ home, transport: cloud, accountId: "test", converter: options.converter ?? new TrivialHtmlConverter() });
  const close = (): void => {
    engine.close();
    cloud.close();
  };
  return { home, cloudDir, cloud, engine, close };
}

export function samplePdfPath(home: string, title = "Incoming paper"): string {
  const path = join(home, `${title.replace(/\W+/g, "-")}.pdf`);
  writeFileSync(path, buildTextPdf({ title, pages: [{ heading: title, lines: ["A paper added from this machine."] }] }));
  return path;
}

export function rootEntry(cloud: FixtureCloud, documentId: string): IndexEntry | undefined {
  return cloud.readRootEntries().entries.find((entry) => entry.id === documentId);
}
