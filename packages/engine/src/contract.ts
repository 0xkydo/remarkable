/**
 * The automation surface, in one place: the CLI (`remarkable contract --json`)
 * and the local API (`GET /api/contract`) serve this same object, and the skill
 * documents it. Additive fields are fine; removing or changing one is a
 * schemaVersion bump.
 */
export const SCHEMA_VERSION = 1;

export interface AgentContract {
  schemaVersion: number;
  cliVersion: string;
  commands: { name: string; flags?: string[]; subcommands?: string[]; json: boolean; purpose: string }[];
  envelope: Record<string, unknown>;
  exitCodes: Record<string, string>;
  errorCodes: string[];
  levels: string[];
  waitTargets: Record<string, string>;
  pagePresets: string[];
  defaultPagePreset: string;
  warnings: { hardFailures: string[]; text: string[]; layout: string[]; minor: string[] };
  identity: Record<string, string>;
  evidence: Record<string, string>;
}

export function agentContract(): AgentContract {
  return {
    schemaVersion: SCHEMA_VERSION,
    cliVersion: "0.1.0",
    commands: [
      { name: "status", json: true, purpose: "library, ops, browser and conversion summary" },
      { name: "contract", json: true, purpose: "this object" },
      { name: "list", flags: ["--folder <name|id>", "--all", "--no-sync", "--reconcile"], json: true, purpose: "items and folders as JSON" },
      { name: "send", flags: ["--folder <name|id>", "--title <t>", "--wait local|cloud|device", "--timeout <ms>", "--preview <out.pdf>", "--page <preset>", "--margin-mm <n>", "--reader"], json: true, purpose: "PDF, local HTML or URL to the library" },
      { name: "convert", flags: ["--out <pdf>", "--page <preset>"], json: true, purpose: "HTML to PDF without sending" },
      { name: "ops", json: true, purpose: "recent operations" },
      { name: "verify", json: true, purpose: "re-read the cloud and report the strongest evidence" },
      { name: "open", json: true, purpose: "fetch and cache a PDF" },
      { name: "sync", json: true, purpose: "reconcile with the transport" },
      { name: "auth", subcommands: ["status", "login", "forget"], json: true, purpose: "credential state without values" },
      { name: "browser", subcommands: ["status", "install"], json: true, purpose: "the chromium-headless-shell download" },
      { name: "device", subcommands: ["status", "sync", "open"], json: true, purpose: "the simulated tablet (fixture mode)" },
      { name: "fixture", subcommands: ["seed"], json: true, purpose: "deterministic demo cloud, no account needed" },
      { name: "bench", json: true, purpose: "launch timings" },
      { name: "serve", json: true, purpose: "loopback HTTP API for the app" },
    ],
    envelope: {
      success: { ok: true, code: "OK", schemaVersion: SCHEMA_VERSION },
      failure: { ok: false, code: "<EngineErrorCode>", error: { message: "string", retryable: "boolean", details: "object" } },
    },
    exitCodes: { "0": "success", "1": "failure", "2": "pending: the wait target was not reached (not an error)", "3": "usage error", "4": "authentication required" },
    errorCodes: [
      "INVALID_INPUT",
      "NOT_FOUND",
      "FOLDER_NOT_FOUND",
      "AUTH_REQUIRED",
      "TRANSPORT_ERROR",
      "BLOB_MISSING",
      "BLOB_HASH_MISMATCH",
      "ROOT_UNREADABLE",
      "UNSUPPORTED_SCHEMA",
      "ROOT_COMMIT_EXHAUSTED",
      "ROOT_READBACK_MISSING",
      "CONVERTER_FAILED",
      "BROWSER_MISSING",
      "BROWSER_INSTALL_FAILED",
      "BROWSER_INSTALL_UNAVAILABLE",
      "SECRETS_UNAVAILABLE",
      "PENDING",
      "STORE_ERROR",
    ],
    levels: ["local", "uploading", "uploaded", "publishing", "published", "cloud-visible", "waiting-for-device", "tablet-sync-observed", "device-verified"],
    waitTargets: { local: "local", cloud: "cloud-visible", device: "tablet-sync-observed (never device-verified)" },
    pagePresets: ["rm-2", "a4", "letter", "rm-paper-pro"],
    defaultPagePreset: "rm-2",
    warnings: {
      hardFailures: ["NO_SELECTABLE_TEXT", "CONVERSION_EMPTY"],
      text: ["TEXT_LOSS", "CLIPPED_CONTENT", "LOW_TEXT", "FONT_FAILED", "FONT_PENDING", "MATH_ERROR", "MATH_COLLAPSED"],
      layout: ["HORIZONTAL_OVERFLOW", "STICKY_HEADER", "BLANK_PAGE", "SPARSE_PAGE", "TALL_BLOCK", "IMAGE_FAILED"],
      minor: ["IFRAME", "OUTLINE_MISSING", "SETTLE_TIMEOUT", "FUNCTION_TIMEOUT", "SELECTOR_MISSING", "INSPECT_UNAVAILABLE", "METADATA_FAILED", "REQUEST_BLOCKED"],
    },
    identity: { operation: "op_<uuid> (op.opId)", document: "uuid (op.docId, never regenerated on replay)", item: "library item id (uuid)" },
    evidence: { strictDeviceProof: "only a device-side probe sets this; tablet-sync-observed and cloud-visible never do" },
  };
}
