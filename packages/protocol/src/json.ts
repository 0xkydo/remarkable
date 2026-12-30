export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse JSON without ever throwing. Returns the value, or undefined for bytes
 * that are not JSON. An empty body parses to an empty object, which keeps
 * tolerant readers working on items whose optional blobs are blank.
 */
export function parseJsonTolerant(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) return {};
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/** Keys of `value` that are not in `known`, with their values, preserved verbatim. */
export function collectUnknown(value: Record<string, unknown>, known: readonly string[]): Record<string, unknown> {
  const knownSet = new Set(known);
  const unknown: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (!knownSet.has(key)) unknown[key] = val;
  }
  return unknown;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Epoch-millisecond timestamps. Sources disagree on units (seconds vs
 * milliseconds) and a few clients emit high-resolution floats, so anything
 * implausible is read as seconds and anything unparsable is dropped.
 */
export function parseEpochMillis(value: unknown): number | undefined {
  const n = asFiniteNumber(value);
  if (n === undefined || n <= 0) return undefined;
  if (n > 1e15) return Math.round(n / 1000);
  if (n > 1e11) return Math.round(n);
  return Math.round(n * 1000);
}
