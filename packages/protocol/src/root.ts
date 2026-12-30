import { isHash, type Hash } from "./hash.js";
import { isPlainObject, asFiniteNumber } from "./json.js";
import { ProtocolError } from "./errors.js";

/** GET /sync/v4/root, kept loose: unknown advisory fields are preserved. */
export interface RootPointer {
  hash: Hash | "";
  generation: number;
  schemaVersion: number | null;
  deletedImmutableAction?: unknown;
  missingHashes?: unknown;
  maxNetworkJobs?: unknown;
  unknown: Record<string, unknown>;
  raw: Record<string, unknown>;
}

const KNOWN_ROOT_KEYS = [
  "hash",
  "generation",
  "schemaVersion",
  "deletedImmutableAction",
  "missingHashes",
  "maxNetworkJobs",
] as const;

export class RootPointerParseError extends ProtocolError {
  constructor(message: string) {
    super("ROOT_POINTER_INVALID", message);
    this.name = "RootPointerParseError";
  }
}

export function parseRootPointer(value: unknown): RootPointer {
  if (!isPlainObject(value)) throw new RootPointerParseError("root response was not a JSON object");
  const hash = value["hash"];
  const generation = asFiniteNumber(value["generation"]);
  const schemaVersion = asFiniteNumber(value["schemaVersion"]);
  if (hash !== undefined && typeof hash !== "string") {
    throw new RootPointerParseError("root hash was not a string");
  }
  if (generation === undefined || generation < 0 || !Number.isSafeInteger(generation)) {
    throw new RootPointerParseError("root generation was missing or not a safe non-negative integer");
  }
  if (typeof hash === "string" && hash !== "" && !isHash(hash)) {
    throw new RootPointerParseError(`root hash '${hash}' is not a sha256 hex digest`);
  }
  const unknown: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (!(KNOWN_ROOT_KEYS as readonly string[]).includes(key)) unknown[key] = val;
  }
  return {
    hash: (hash as string | undefined) ?? "",
    generation,
    schemaVersion: schemaVersion === undefined ? null : schemaVersion,
    ...(value["deletedImmutableAction"] === undefined ? {} : { deletedImmutableAction: value["deletedImmutableAction"] }),
    ...(value["missingHashes"] === undefined ? {} : { missingHashes: value["missingHashes"] }),
    ...(value["maxNetworkJobs"] === undefined ? {} : { maxNetworkJobs: value["maxNetworkJobs"] }),
    unknown,
    raw: value as Record<string, unknown>,
  };
}

export function isEmptyRoot(pointer: RootPointer): boolean {
  return pointer.hash === "";
}

export interface CommitRootRequest {
  hash: Hash;
  /** the generation observed when this commit was prepared */
  generation: number;
  broadcast: boolean;
}

/** Schema versions this client can read. Newer versions fail closed before writing. */
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = [3, 4];

export function isSchemaSupported(pointer: RootPointer): boolean {
  if (pointer.schemaVersion === null) return true;
  return SUPPORTED_SCHEMA_VERSIONS.includes(pointer.schemaVersion);
}
