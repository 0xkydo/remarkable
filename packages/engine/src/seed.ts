import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildFolderBlobs,
  buildPdfDocumentBlobs,
  buildTextPdf,
  newDocumentId,
  parseIndex,
  sha256,
  type IndexEntry,
  serializeItemIndex,
  serializeRootIndex,
} from "@remarkable/protocol";
import { mulberry32 } from "./util.js";

export interface SeedCorpusOptions {
  dir: string;
  /** total catalog entries (folders + documents) */
  items: number;
  folders: number;
  /** how many documents also carry real PDF bytes; the rest are metadata-only */
  pdfDocuments: number;
  seed: number;
  accountId: string;
  schemaVersion: number;
}

export interface SeedResult {
  dir: string;
  rootHash: string;
  generation: number;
  entries: number;
  documents: number;
  folders: number;
  pdfDocuments: number;
  blastRadiusBytes: number;
}

const TOPICS = [
  "Local-first sync",
  "Retrieval evaluation",
  "Consensus",
  "Compilers",
  "Graph learning",
  "Storage engines",
  "Human factors",
  "Latency measurement",
  "Type systems",
  "Neural rendering",
];

function writeBlob(dir: string, bytes: Uint8Array): string {
  const hash = sha256(bytes);
  const path = join(dir, "blobs", hash.slice(0, 2), hash);
  if (!existsSync(path)) {
    mkdirSync(join(dir, "blobs", hash.slice(0, 2)), { recursive: true });
    writeFileSync(path, bytes);
  }
  return hash;
}

function paperPage(index: number, title: string, topic: string): { heading?: string; lines: string[] } {
  const paragraphs = [
    `We study how quickly a paper becomes readable when the reader already holds the catalog on disk. Entry ${index} of the ${topic} series exposes the tension between freshness and first paint.`,
    "Our measurement harness starts a process, opens the local store, serves the cached list, and only then reconciles the cloud root. The user-visible claim is the time to the cached list, not the time to a finished sync.",
    "We find that a single root read is enough to decide that nothing changed, and that changed items cost one index plus two small metadata blobs. PDF bytes are fetched lazily and cached by their own hash, so annotations never invalidate them.",
    "A generation-checked root commit plus a read-back after a lost response keeps uploads idempotent: the document identity is minted locally and never replaced, so a replay after a crash collides with nothing.",
    "We conclude that honest progress states matter more than optimistic ones: 'uploaded', 'in cloud', 'tablet synced', and 'on device' are separate claims with separate evidence.",
  ];
  return { heading: title, lines: paragraphs };
}

export function seedFixtureCloud(options: SeedCorpusOptions): SeedResult {
  const { dir, items, folders, pdfDocuments, seed, accountId, schemaVersion } = options;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "blobs"), { recursive: true });
  mkdirSync(join(dir, "device", "pdfs"), { recursive: true });
  const random = mulberry32(seed);
  const now = Date.now();

  const rootEntries: IndexEntry[] = [];
  let createdFolders = 0;
  const folderIds: string[] = [];

  for (let index = 0; index < folders && createdFolders + 1 < items; index++) {
    const documentId = newDocumentId();
    const name = `${TOPICS[index % TOPICS.length]} ${String(index + 1).padStart(2, "0")}`;
    const created = now - Math.floor(random() * 90 * 24 * 3600_000);
    const { metadata, content } = buildFolderBlobs({ visibleName: name, parent: "", createdTime: created });
    const metaHash = writeBlob(dir, metadata);
    const contentHash = writeBlob(dir, content);
    const itemEntries: IndexEntry[] = [
      { hash: contentHash, type: 0, id: `${documentId}.content`, subfiles: 0, size: content.byteLength },
      { hash: metaHash, type: 0, id: `${documentId}.metadata`, subfiles: 0, size: metadata.byteLength },
    ];
    const itemIndex = serializeItemIndex(documentId, itemEntries);
    writeBlob(dir, itemIndex.bytes);
    rootEntries.push({ hash: itemIndex.hash, type: 0, id: documentId, subfiles: 2, size: 0 });
    folderIds.push(documentId);
    createdFolders += 1;
  }

  let documents = 0;
  let pdfs = 0;
  while (createdFolders + documents < items) {
    const documentId = newDocumentId();
    const topic = TOPICS[Math.floor(random() * TOPICS.length)]!;
    const name = `Paper ${String(documents + 1).padStart(4, "0")} — ${topic}`;
    const parent = documents % 5 === 0 ? "" : folderIds[Math.floor(random() * folderIds.length)] ?? "";
    const created = now - Math.floor(random() * 200 * 24 * 3600_000);
    const pageCount = 2 + Math.floor(random() * 5);
    const withPdf = pdfs < pdfDocuments;
    const pdfBytes = withPdf
      ? buildTextPdf({
          title: name,
          pages: Array.from({ length: pageCount }, (_, pageIndex) => paperPage(documents * 10 + pageIndex, name, topic)),
        })
      : undefined;
    const pageIds = Array.from({ length: pageCount }, () => newDocumentId());
    const blobs = buildPdfDocumentBlobs({
      visibleName: name,
      parent,
      pageCount,
      sizeInBytes: pdfBytes?.byteLength ?? 0,
      createdTime: created,
      documentId,
      pages: pageIds,
      documentMetadata: { authors: ["A. Researcher", "B. Coauthor"], title: name, publicationDate: String(2019 + (documents % 7)) },
    });
    const metaHash = writeBlob(dir, blobs.metadata);
    const contentHash = writeBlob(dir, blobs.content);
    const pagedataHash = writeBlob(dir, blobs.pagedata);
    const itemEntries: IndexEntry[] = [
      { hash: contentHash, type: 0, id: `${documentId}.content`, subfiles: 0, size: blobs.content.byteLength },
      { hash: metaHash, type: 0, id: `${documentId}.metadata`, subfiles: 0, size: blobs.metadata.byteLength },
      { hash: pagedataHash, type: 0, id: `${documentId}.pagedata`, subfiles: 0, size: blobs.pagedata.byteLength },
    ];
    if (pdfBytes !== undefined) {
      const pdfHash = writeBlob(dir, pdfBytes);
      itemEntries.push({ hash: pdfHash, type: 0, id: `${documentId}.pdf`, subfiles: 0, size: pdfBytes.byteLength });
    }
    const itemIndex = serializeItemIndex(documentId, itemEntries);
    writeBlob(dir, itemIndex.bytes);
    rootEntries.push({ hash: itemIndex.hash, type: 0, id: documentId, subfiles: itemEntries.length, size: pdfBytes?.byteLength ?? 0 });
    documents += 1;
    if (withPdf) pdfs += 1;
  }

  const root = serializeRootIndex(rootEntries);
  writeBlob(dir, root.bytes);
  writeFileSync(
    join(dir, "cloud.json"),
    JSON.stringify(
      {
        accountId,
        generation: 1,
        rootHash: root.hash,
        schemaVersion,
        appDeviceId: "fixture-app-device-1",
        createdAt: now,
      },
      null,
      2,
    ),
  );
  return {
    dir,
    rootHash: root.hash,
    generation: 1,
    entries: rootEntries.length,
    documents,
    folders: createdFolders,
    pdfDocuments: pdfs,
    blastRadiusBytes: 0,
  };
}

export interface DemoPaper {
  name: string;
  folder: string;
  authors: string[];
  year: number;
  pages: string[][];
}

/** Filler that keeps the sample pages looking like a real two-column-free paper. */
const DEMO_PADDING = [
  "We instrument the engine rather than the interface: every catalogue read, blob fetch and root commit is timestamped, so the numbers in the report can be reproduced from the event log alone.",
  "The list is served from SQLite before the first network call returns. In our measurements the difference between a warm start and a cold start is the difference between one small root read and a full item walk.",
  "Because items are immutable and the root is the only mutable pointer, a reader can keep a previous tree and diff a new one without locking the writer. Optimistic concurrency then reduces to a generation compare-and-swap.",
  "Crash safety comes from ordering, not from luck: the document identity is durable before the first byte is sent, every accepted blob is journalled, and the root is re-read after an ambiguous response.",
  "We deliberately keep the device claim separate. A catalog read and a socket frame tell us the account changed; only a probe of the tablet tells us the PDF is there.",
  "Concurrency is bounded and configurable because no public rate contract exists. Four parallel metadata reads with jittered retries has been enough for corpora in the low thousands.",
  "The cost of a metadata-only item is three small blobs. At three thousand entries the whole catalog is a few megabytes, which is why the list can be answered from disk in single-digit milliseconds.",
  "Nothing in the reader depends on the converter. An HTML page becomes a PDF locally, and from that point the same state machine, the same cache keys and the same badges apply.",
];

const DEMO_PAPERS: DemoPaper[] = [
  {
    name: "Reading papers at the speed of the filesystem",
    folder: "Papers",
    authors: ["M. Ito", "K. Duarte"],
    year: 2026,
    pages: [
      [
        "Most reading applications treat the network as the first source of truth. We invert that: the catalog on disk is served first, and the cloud is reconciled behind the interface.",
        "A paper is a PDF plus a handful of small JSON blobs. Rendering the list needs the JSON; reading needs the PDF. Both are cached independently, and the PDF is addressed by its own hash.",
      ],
      [
        "We measure launch to a usable list on a corpus of thousands of entries. Warm starts reach the list before the first root read returns, because the list does not wait for the network at all.",
        "Cold starts pay one root read plus the changed item indexes. Unchanged entries are never refetched: their item hash in the root record is the whole change detector.",
      ],
    ],
  },
  {
    name: "Honest progress: uploaded, in cloud, on device",
    folder: "Papers",
    authors: ["S. Okafor"],
    year: 2025,
    pages: [
      [
        "A file transfer crosses four boundaries: local bytes, accepted blobs, a committed root, and a device that has read them. Collapsing those into one green checkmark is how users learn to distrust the interface.",
        "Each boundary has evidence. Blob PUT success proves the cloud holds immutable bytes. A fresh root read proves the library references the document. A device-side probe proves the tablet holds the PDF.",
      ],
      [
        "Neither a broadcast nor a sync event proves which documents a tablet fetched. Notifications wake us, they do not certify us.",
        "Our state machine therefore persists every transition and re-derives the badge from storage after a crash, rather than from an in-memory promise.",
      ],
    ],
  },
  {
    name: "Generation-checked roots and the lost response problem",
    folder: "Systems",
    authors: ["L. Petrov", "R. Chen"],
    year: 2024,
    pages: [
      [
        "Content-addressed storage makes writes idempotent but leaves one mutable pointer. Optimistic concurrency on that pointer turns a distributed rename problem into a compare-and-swap.",
        "The interesting failure is not the conflict but the lost response: the server applied the swap, the client never heard. Retrying blindly with the old generation looks like a conflict.",
      ],
      [
        "We read the root back before deciding. If our item is already reachable with our item hash, the operation succeeded and the journal advances without minting a second identity.",
        "Replaying the remaining stages then touches only blobs that were never recorded as uploaded.",
      ],
    ],
  },
  {
    name: "Lazy PDF fetch for annotation-heavy libraries",
    folder: "Papers",
    authors: ["H. Nakamura"],
    year: 2023,
    pages: [
      [
        "Annotations rewrite the document's metadata and ink sidecars, so the document hash changes constantly. The original PDF does not.",
        "Caching by PDF hash means a reader that opens the same paper every morning downloads the file once, regardless of how much ink was added.",
      ],
      [
        "We also sketch the thumbnail problem: eager thumbnail generation makes a list view slow. We ship the list without images and let the reader render pages on demand.",
      ],
    ],
  },
  {
    name: "Tolerating tomorrow's metadata",
    folder: "Systems",
    authors: ["A. Silva"],
    year: 2026,
    pages: [
      [
        "Index formats and JSON schemas change without a public contract. A strict parser turns a vendor update into an empty library.",
        "We keep unknown JSON keys verbatim and preserve unparsable index lines, so a later client can still round-trip what an earlier one wrote.",
      ],
      [
        "Writes fail closed: if the root reports an index schema we do not understand, we still read the tree but refuse to commit a new root until the reader learns the format.",
      ],
    ],
  },
];

export interface DemoSeedResult {
  rootHash: string;
  generation: number;
  documents: number;
  folders: number;
  pdfHash: string;
}

/** A small, realistic library for the demo: three folders and five readable papers. */
export function seedDemoLibrary(options: { dir: string; accountId: string; schemaVersion?: number }): DemoSeedResult {
  const { dir, accountId } = options;
  const schemaVersion = options.schemaVersion ?? 4;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "blobs"), { recursive: true });
  mkdirSync(join(dir, "device", "pdfs"), { recursive: true });
  const now = Date.now();
  const rootEntries: IndexEntry[] = [];
  const folderIds = new Map<string, string>();

  for (const name of ["Papers", "Systems", "To read"]) {
    const documentId = newDocumentId();
    folderIds.set(name, documentId);
    const { metadata, content } = buildFolderBlobs({ visibleName: name, parent: "", createdTime: now - 20 * 24 * 3600_000 });
    const metaHash = writeBlob(dir, metadata);
    const contentHash = writeBlob(dir, content);
    const itemIndex = serializeItemIndex(documentId, [
      { hash: contentHash, type: 0, id: `${documentId}.content`, subfiles: 0, size: content.byteLength },
      { hash: metaHash, type: 0, id: `${documentId}.metadata`, subfiles: 0, size: metadata.byteLength },
    ]);
    writeBlob(dir, itemIndex.bytes);
    rootEntries.push({ hash: itemIndex.hash, type: 0, id: documentId, subfiles: 2, size: 0 });
  }

  let pdfHash = "";
  DEMO_PAPERS.forEach((paper, index) => {
    const documentId = newDocumentId();
    const parentId = folderIds.get(paper.folder) ?? "";
    const created = now - (index + 1) * 36 * 3600_000;
    const pdfBytes = buildTextPdf({
      title: paper.name,
      pages: paper.pages.map((lines, pageIndex) => ({
        ...(pageIndex === 0 ? { heading: paper.name } : {}),
        lines: [...lines, DEMO_PADDING[(index * 3 + pageIndex) % DEMO_PADDING.length]!, DEMO_PADDING[(index * 3 + pageIndex + 2) % DEMO_PADDING.length]!],
      })),
    });
    pdfHash = pdfHash === "" ? sha256(pdfBytes) : pdfHash;
    const pageIds = paper.pages.map(() => newDocumentId());
    const blobs = buildPdfDocumentBlobs({
      visibleName: paper.name,
      parent: parentId,
      pageCount: paper.pages.length,
      sizeInBytes: pdfBytes.byteLength,
      createdTime: created,
      documentId,
      pages: pageIds,
      documentMetadata: { authors: paper.authors, title: paper.name, publicationDate: String(paper.year) },
    });
    const metaHash = writeBlob(dir, blobs.metadata);
    const contentHash = writeBlob(dir, blobs.content);
    const pagedataHash = writeBlob(dir, blobs.pagedata);
    const hash = writeBlob(dir, pdfBytes);
    const itemEntries: IndexEntry[] = [
      { hash: contentHash, type: 0, id: `${documentId}.content`, subfiles: 0, size: blobs.content.byteLength },
      { hash: metaHash, type: 0, id: `${documentId}.metadata`, subfiles: 0, size: blobs.metadata.byteLength },
      { hash: pagedataHash, type: 0, id: `${documentId}.pagedata`, subfiles: 0, size: blobs.pagedata.byteLength },
      { hash, type: 0, id: `${documentId}.pdf`, subfiles: 0, size: pdfBytes.byteLength },
    ];
    const itemIndex = serializeItemIndex(documentId, itemEntries);
    writeBlob(dir, itemIndex.bytes);
    rootEntries.push({ hash: itemIndex.hash, type: 0, id: documentId, subfiles: 4, size: pdfBytes.byteLength });
  });

  const root = serializeRootIndex(rootEntries);
  writeBlob(dir, root.bytes);
  writeFileSync(
    join(dir, "cloud.json"),
    JSON.stringify({ accountId, generation: 1, rootHash: root.hash, schemaVersion, appDeviceId: "fixture-app-device-1", createdAt: now }, null, 2),
  );
  return { rootHash: root.hash, generation: 1, documents: DEMO_PAPERS.length, folders: folderIds.size, pdfHash };
}

/** Add one more cloud-side document, as if the official app uploaded it. */
export function injectCloudDocument(dir: string, input: { name: string; parent?: string }): { documentId: string; rootHash: string } {
  const cloud = JSON.parse(readFileSync(join(dir, "cloud.json"), "utf8")) as { generation: number; rootHash: string; schemaVersion: number };
  const rootBytes = readFileSync(join(dir, "blobs", cloud.rootHash.slice(0, 2), cloud.rootHash));
  const entries = parseIndex(rootBytes.toString("utf8")).entries;
  const documentId = newDocumentId();
  const created = Date.now();
  const pdfBytes = buildTextPdf({ title: input.name, pages: [{ heading: input.name, lines: ["Injected by the fake cloud to simulate another writer."] }] });
  const blobs = buildPdfDocumentBlobs({
    visibleName: input.name,
    parent: input.parent ?? "",
    pageCount: 1,
    sizeInBytes: pdfBytes.byteLength,
    createdTime: created,
    documentId,
    pages: [newDocumentId()],
  });
  const metaHash = writeBlob(dir, blobs.metadata);
  const contentHash = writeBlob(dir, blobs.content);
  const pagedataHash = writeBlob(dir, blobs.pagedata);
  const pdfHash = writeBlob(dir, pdfBytes);
  const itemIndex = serializeItemIndex(documentId, [
    { hash: contentHash, type: 0, id: `${documentId}.content`, subfiles: 0, size: blobs.content.byteLength },
    { hash: metaHash, type: 0, id: `${documentId}.metadata`, subfiles: 0, size: blobs.metadata.byteLength },
    { hash: pagedataHash, type: 0, id: `${documentId}.pagedata`, subfiles: 0, size: blobs.pagedata.byteLength },
    { hash: pdfHash, type: 0, id: `${documentId}.pdf`, subfiles: 0, size: pdfBytes.byteLength },
  ]);
  writeBlob(dir, itemIndex.bytes);
  const next = serializeRootIndex([...entries, { hash: itemIndex.hash, type: 0, id: documentId, subfiles: 4, size: pdfBytes.byteLength }]);
  writeBlob(dir, next.bytes);
  writeFileSync(join(dir, "cloud.json"), JSON.stringify({ ...cloud, generation: cloud.generation + 1, rootHash: next.hash }, null, 2));
  return { documentId, rootHash: next.hash };
}
