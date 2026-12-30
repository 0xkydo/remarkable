import { isPlainObject, parseJsonTolerant } from "@remarkable/protocol";

export interface DiscoveredEndpoints {
  notifications: string | null;
  webapp: string | null;
  unknown: Record<string, unknown>;
}

/** GET /discovery/v1/endpoints — hostnames stay tunable, this only fills them in. */
export async function resolveEndpoints(input: { discoveryHost: string; fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<DiscoveredEndpoints> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(`${input.discoveryHost}/discovery/v1/endpoints`, {
    signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
  });
  if (!response.ok) throw new Error(`endpoint discovery failed with HTTP ${response.status}`);
  const parsed = parseJsonTolerant(await response.text());
  if (!isPlainObject(parsed)) throw new Error("endpoint discovery returned a non-object body");
  const unknown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== "notifications" && key !== "webapp") unknown[key] = value;
  }
  return {
    notifications: typeof parsed["notifications"] === "string" ? parsed["notifications"] : null,
    webapp: typeof parsed["webapp"] === "string" ? parsed["webapp"] : null,
    unknown,
  };
}

/** A `tectonic` JWT claim names the region whose sync host serves the account. */
export function regionalSyncHost(claim: unknown, base = "https://.tectonic.remarkable.com"): string | null {
  if (typeof claim !== "string" || !/^[a-z0-9][a-z0-9-]{0,15}$/.test(claim)) return null;
  return base.replace("https://.", `https://${claim}.`);
}
