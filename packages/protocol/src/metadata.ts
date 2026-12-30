import { collectUnknown, parseEpochMillis, parseJsonTolerant, asString, isPlainObject } from "./json.js";

export type ItemKind = "folder" | "pdf" | "epub" | "notebook" | "other";

export interface ItemMetadata {
  visibleName: string;
  /** "" is the library root, "trash" the trash pseudo-parent */
  parent: string;
  type: string | undefined;
  createdTime: number | undefined;
  lastModified: number | undefined;
  lastOpened: number | undefined;
  version: number | undefined;
  deleted: boolean;
  pinned: boolean;
  unknown: Record<string, unknown>;
  raw: Record<string, unknown>;
}

const KNOWN_METADATA_KEYS = [
  "visibleName",
  "parent",
  "type",
  "createdTime",
  "lastModified",
  "lastOpened",
  "lastOpenedPage",
  "pinned",
  "version",
  "deleted",
  "metadatamodified",
  "modified",
  "synced",
  "deletedPermanently",
] as const;

export function parseMetadata(text: string): ItemMetadata {
  const parsed = parseJsonTolerant(text);
  const value = isPlainObject(parsed) ? parsed : {};
  const deleted = value["deleted"] === true || value["deletedPermanently"] === true;
  return {
    visibleName: asString(value["visibleName"]) ?? "",
    parent: asString(value["parent"]) ?? "",
    type: asString(value["type"]),
    createdTime: parseEpochMillis(value["createdTime"]),
    lastModified: parseEpochMillis(value["lastModified"]),
    lastOpened: parseEpochMillis(value["lastOpened"]),
    version: (() => {
      const v = value["version"];
      return typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined;
    })(),
    deleted,
    pinned: value["pinned"] === true,
    unknown: collectUnknown(value, KNOWN_METADATA_KEYS),
    raw: value,
  };
}

export interface ItemContent {
  fileType: string | undefined;
  pageCount: number | undefined;
  sizeInBytes: number | undefined;
  tags: unknown;
  unknown: Record<string, unknown>;
  raw: Record<string, unknown>;
}

const KNOWN_CONTENT_KEYS = [
  "fileType",
  "pageCount",
  "originalPageCount",
  "pages",
  "sizeInBytes",
  "tags",
  "documentMetadata",
  "formatVersion",
  "extraMetadata",
  "lastOpenedPage",
  "lineHeight",
  "margins",
  "orientation",
  "textAlignment",
  "textScale",
  "zoomMode",
  "coverPageNumber",
  "redirectionPageMap",
  "pageTags",
  "fontName",
  "customZoomScale",
  "customZoomCenterX",
  "customZoomCenterY",
  "customZoomPageWidth",
  "customZoomPageHeight",
  "customZoomOrientation",
  "viewBackgroundFilter",
] as const;

export function parseContent(text: string | undefined): ItemContent {
  const parsed = text === undefined ? {} : parseJsonTolerant(text);
  const value = isPlainObject(parsed) ? parsed : {};
  const pageCount = value["pageCount"];
  const sizeInBytes = value["sizeInBytes"];
  return {
    fileType: asString(value["fileType"]),
    pageCount: typeof pageCount === "number" ? pageCount : typeof pageCount === "string" && pageCount.trim() !== "" ? Number(pageCount) || undefined : undefined,
    sizeInBytes: typeof sizeInBytes === "number" ? sizeInBytes : typeof sizeInBytes === "string" && sizeInBytes.trim() !== "" ? Number(sizeInBytes) || undefined : undefined,
    tags: value["tags"],
    unknown: collectUnknown(value, KNOWN_CONTENT_KEYS),
    raw: value,
  };
}

export function classifyItem(metadata: Pick<ItemMetadata, "type">, content: Pick<ItemContent, "fileType">): ItemKind {
  if (metadata.type === "CollectionType") return "folder";
  switch (content.fileType) {
    case "pdf":
      return "pdf";
    case "epub":
      return "epub";
    case "notebook":
      return "notebook";
    default:
      return metadata.type === "DocumentType" ? "other" : "other";
  }
}

/** Build the .metadata and .content bytes for a PDF this client creates. */
export function buildPdfDocumentBlobs(input: {
  visibleName: string;
  parent: string;
  pageCount: number;
  sizeInBytes: number;
  createdTime: number;
  documentId: string;
  pages: readonly string[];
  documentMetadata?: Record<string, unknown>;
}): { metadata: Uint8Array; content: Uint8Array; pagedata: Uint8Array } {
  const metadata = {
    visibleName: input.visibleName,
    parent: input.parent,
    type: "DocumentType",
    lastModified: String(input.createdTime),
    createdTime: String(input.createdTime),
    lastOpened: "0",
    lastOpenedPage: 0,
    pinned: false,
    version: 1,
    synced: true,
    metadatamodified: false,
    modified: false,
    deleted: false,
  };
  const content = {
    fileType: "pdf",
    formatVersion: 1,
    coverPageNumber: -1,
    lineHeight: -1,
    margins: 125,
    orientation: "portrait",
    textAlignment: "justify",
    textScale: 1,
    zoomMode: "bestFit",
    fontName: "",
    tags: [],
    pageTags: [],
    pageCount: input.pageCount,
    originalPageCount: input.pageCount,
    pages: [...input.pages],
    redirectionPageMap: input.pages.map((_, index) => index),
    sizeInBytes: String(input.sizeInBytes),
    documentMetadata: input.documentMetadata ?? {},
    extraMetadata: {},
  };
  return {
    metadata: new TextEncoder().encode(JSON.stringify(metadata)),
    content: new TextEncoder().encode(JSON.stringify(content)),
    pagedata: new TextEncoder().encode("\n".repeat(input.pageCount)),
  };
}

export function buildFolderBlobs(input: { visibleName: string; parent: string; createdTime: number }): {
  metadata: Uint8Array;
  content: Uint8Array;
} {
  const metadata = {
    visibleName: input.visibleName,
    parent: input.parent,
    type: "CollectionType",
    lastModified: String(input.createdTime),
    createdTime: String(input.createdTime),
    pinned: false,
    version: 1,
    synced: true,
    deleted: false,
  };
  const content = { tags: [] };
  return {
    metadata: new TextEncoder().encode(JSON.stringify(metadata)),
    content: new TextEncoder().encode(JSON.stringify(content)),
  };
}
