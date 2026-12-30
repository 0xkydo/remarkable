import { isPlainObject } from "./json.js";

/**
 * A parsed notification frame. Only attributes we can defend are surfaced;
 * everything else stays in `attributes` so later evidence work is not blocked.
 */
export interface NotificationEvent {
  event: string;
  sourceDeviceId: string | undefined;
  sourceDeviceDesc: string | undefined;
  documentId: string | undefined;
  visibleName: string | undefined;
  generation: number | undefined;
  attributes: Record<string, unknown>;
  fromDevice: (ownDeviceId: string | undefined) => boolean;
  raw: unknown;
}

export function parseNotification(text: string): NotificationEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(value)) return undefined;
  const message = value["message"];
  if (!isPlainObject(message)) return undefined;
  const attributes = message["attributes"];
  if (!isPlainObject(attributes)) return undefined;
  const event = typeof attributes["event"] === "string" ? attributes["event"] : undefined;
  if (event === undefined) return undefined;
  const generationRaw = attributes["generation"];
  const generation = typeof generationRaw === "number" ? generationRaw : typeof generationRaw === "string" ? Number(generationRaw) : undefined;
  const sourceDeviceId = typeof attributes["sourceDeviceID"] === "string" ? attributes["sourceDeviceID"] : undefined;
  const documentId = typeof attributes["id"] === "string" ? attributes["id"] : typeof attributes["ID"] === "string" ? (attributes["ID"] as string) : undefined;
  return {
    event,
    sourceDeviceId,
    sourceDeviceDesc: typeof attributes["sourceDeviceDesc"] === "string" ? attributes["sourceDeviceDesc"] : undefined,
    documentId,
    visibleName: typeof attributes["vissibleName"] === "string" ? attributes["vissibleName"] : undefined,
    generation: Number.isFinite(generation) ? generation : undefined,
    attributes,
    fromDevice: (ownDeviceId) => ownDeviceId !== undefined && sourceDeviceId === ownDeviceId,
    raw: value,
  };
}

/**
 * What a notification can and cannot prove.
 *
 * A SyncComplete frame says some client finished a sync cycle. It does not say
 * which documents reached which device, and reMarkable tablets fetch document
 * PDFs lazily. So even a tablet-authored frame stays "tablet sync observed"
 * until a device-side probe shows the bytes.
 */
export function notificationEvidence(event: NotificationEvent): {
  level: "broadcast" | "tablet-sync-observed";
  strictDeviceProof: false;
} {
  return {
    level: event.event === "SyncComplete" ? "tablet-sync-observed" : "broadcast",
    strictDeviceProof: false,
  };
}
