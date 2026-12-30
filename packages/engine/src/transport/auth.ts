import { ProtocolError } from "@remarkable/protocol";

export interface TokenProvider {
  /** Fetch a user token, reusing the cached one unless it is near expiry or force is set. */
  getToken(options?: { force?: boolean }): Promise<string>;
  /** Diagnostics only: never a token value. */
  describe(): { expiresAt: number | null; refreshes: number; lastError: string | null };
}

export interface JwtClaims {
  exp?: number;
  iat?: number;
  tectonic?: string;
  scopes?: string;
  [key: string]: unknown;
}

/** Decode a JWT payload locally. This is parsing, not signature validation. */
export function decodeJwtClaims(token: string): JwtClaims | undefined {
  const parts = token.split(".");
  if (parts.length < 2 || parts[1] === undefined) return undefined;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const value = JSON.parse(json) as unknown;
    return typeof value === "object" && value !== null ? (value as JwtClaims) : undefined;
  } catch {
    return undefined;
  }
}

export interface UserTokenProviderOptions {
  authHost: string;
  deviceToken: string;
  /** configured hint used when the token carries no exp claim */
  ttlHintSeconds: number;
  refreshMarginSeconds: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * User tokens are short lived and single-flight: concurrent callers wait on one
 * refresh, and a token inside the refresh margin is renewed before it is used.
 * A rejected device token is a re-pairing case, not a retry case.
 */
export class DeviceUserTokenProvider implements TokenProvider {
  readonly #options: UserTokenProviderOptions;
  readonly #now: () => number;
  #token: string | null = null;
  #expiresAt: number | null = null;
  #inflight: Promise<string> | null = null;
  #refreshes = 0;
  #lastError: string | null = null;

  constructor(options: UserTokenProviderOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
  }

  describe(): { expiresAt: number | null; refreshes: number; lastError: string | null } {
    return { expiresAt: this.#expiresAt, refreshes: this.#refreshes, lastError: this.#lastError };
  }

  async getToken(options: { force?: boolean } = {}): Promise<string> {
    const now = this.#now();
    if (!options.force && this.#token !== null && this.#expiresAt !== null && this.#expiresAt - this.#options.refreshMarginSeconds * 1000 > now) {
      return this.#token;
    }
    if (this.#inflight !== null) return this.#inflight;
    this.#inflight = this.#refresh().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  async #refresh(): Promise<string> {
    const fetchImpl = this.#options.fetchImpl ?? fetch;
    try {
      const response = await fetchImpl(`${this.#options.authHost}/token/json/2/user/new`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#options.deviceToken}` },
      });
      if (response.status === 401 || response.status === 403) {
        this.#lastError = `device token rejected (${response.status}); pair again`;
        throw new ProtocolError("AUTH_REQUIRED", this.#lastError);
      }
      if (!response.ok) {
        this.#lastError = `user token request failed with ${response.status}`;
        throw new ProtocolError("AUTH_REFRESH_FAILED", this.#lastError);
      }
      const token = (await response.text()).trim();
      if (token === "") throw new ProtocolError("AUTH_REFRESH_FAILED", "user token response was empty");
      const claims = decodeJwtClaims(token);
      const ttlSeconds = claims?.exp !== undefined ? Math.max(0, claims.exp * 1000 - this.#now()) / 1000 : this.#options.ttlHintSeconds;
      this.#token = token;
      this.#expiresAt = this.#now() + Math.max(0, ttlSeconds) * 1000;
      this.#refreshes += 1;
      this.#lastError = null;
      return token;
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }
}

export interface RegisterDeviceInput {
  authHost: string;
  oneTimeCode: string;
  deviceId: string;
  deviceDescription: string;
  fetchImpl?: typeof fetch;
}

/**
 * One-time-code pairing: the account holder copies eight characters from
 * my.remarkable.com/device/desktop/connect. Returns a long-lived device token
 * that belongs in the OS keychain, never in the repo or a data folder.
 */
export async function registerDevice(input: RegisterDeviceInput): Promise<{ deviceToken: string; deviceId: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(`${input.authHost}/token/json/2/device/new`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: input.oneTimeCode.trim(), deviceDesc: input.deviceDescription, deviceID: input.deviceId }),
  });
  const body = (await response.text()).trim();
  if (!response.ok) {
    throw new ProtocolError("AUTH_REQUIRED", `device registration failed with HTTP ${response.status}: ${body.slice(0, 200)}`);
  }
  if (body === "") throw new ProtocolError("AUTH_REQUIRED", "device registration returned an empty token");
  return { deviceToken: body, deviceId: input.deviceId };
}
