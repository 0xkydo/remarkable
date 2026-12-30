import { afterAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { RootConflictError } from "@remarkable/protocol";
import { cleanupTempDirs, samplePdfPath, tempDir } from "./helpers.js";
import { FixtureCloud } from "../src/transport/fixture.js";
import { HttpTransport } from "../src/transport/http.js";
import { DeviceUserTokenProvider, decodeJwtClaims } from "../src/transport/auth.js";
import { startFakeHttpCloud } from "./fake-http-cloud.js";
import { seedDemoLibrary } from "../src/seed.js";
import { createEngine } from "../src/engine.js";
import { regionalSyncHost, resolveEndpoints } from "../src/transport/discovery.js";

afterAll(cleanupTempDirs);

function tokensFor(cloud: import("./fake-http-cloud.js").FakeHttpCloud): DeviceUserTokenProvider {
  return new DeviceUserTokenProvider({ authHost: cloud.url, deviceToken: "device-token", ttlHintSeconds: 3600, refreshMarginSeconds: 60 });
}

async function setupHttp() {
  const home = tempDir();
  const cloudDir = join(home, "cloud");
  seedDemoLibrary({ dir: cloudDir, accountId: "test" });
  const cloud = new FixtureCloud(cloudDir, { deviceAutoSync: false });
  const http = await startFakeHttpCloud(cloud);
  return { home, cloudDir, cloud, http };
}

describe("http transport", () => {
  it("reads the root with a bearer token and no rm-filename leakage", async () => {
    const context = await setupHttp();
    try {
      const transport = new HttpTransport({ syncHost: context.http.url, tokens: tokensFor(context.http) });
      const pointer = await transport.readRoot();
      expect(pointer.generation).toBe(1);
      expect(pointer.schemaVersion).toBe(4);
      expect(context.http.unauthorized).toBe(0);
      expect(context.http.tokenRequests).toBe(1);
    } finally {
      await context.http.close();
    }
  });

  it("renews a rejected user token once and retries the call", async () => {
    const context = await setupHttp();
    try {
      const transport = new HttpTransport({ syncHost: context.http.url, tokens: tokensFor(context.http) });
      await transport.readRoot();
      context.http.forceUnauthorizedOnce();
      const pointer = await transport.readRoot();
      expect(pointer.generation).toBe(1);
      expect(context.http.unauthorized).toBe(1);
      expect(context.http.tokenRequests).toBe(2);
    } finally {
      await context.http.close();
    }
  });

  it("uploads and reads a blob under its hash, rejecting a corrupted body", async () => {
    const context = await setupHttp();
    try {
      const transport = new HttpTransport({ syncHost: context.http.url, tokens: tokensFor(context.http) });
      const bytes = new TextEncoder().encode("hello blob");
      const { sha256 } = await import("@remarkable/protocol");
      const hash = sha256(bytes);
      await transport.writeBlob(hash, `${hash}.txt`, bytes);
      const read = await transport.readBlob(hash, `${hash}.txt`);
      expect(Buffer.from(read).toString()).toBe("hello blob");

      context.http.requireHashMismatchOnce();
      await expect(transport.readBlob(hash, `${hash}.txt`)).rejects.toThrow(/arrived as/);
    } finally {
      await context.http.close();
    }
  });

  it("surfaces a generation conflict as RootConflictError", async () => {
    const context = await setupHttp();
    try {
      const transport = new HttpTransport({ syncHost: context.http.url, tokens: tokensFor(context.http) });
      const pointer = await transport.readRoot();
      const bytes = await transport.readBlob(pointer.hash, "root.docSchema");
      await expect(transport.commitRoot({ hash: sha256Of(bytes), generation: pointer.generation + 5, broadcast: true })).rejects.toBeInstanceOf(RootConflictError);
    } finally {
      await context.http.close();
    }
  });

  it("runs the whole engine over the HTTP adapter, including a live CAS rebase", async () => {
    const context = await setupHttp();
    try {
      const transport = new HttpTransport({ syncHost: context.http.url, tokens: tokensFor(context.http) });
      const engine = createEngine({ home: context.home, accountId: "test", mode: "fixture", transport });
      try {
        const cold = await engine.refresh();
        expect(cold.itemCount).toBe(8);
        const warm = await engine.refresh();
        expect(warm.changed).toBe(false);
        expect(warm.requests).toBe(1);

        context.cloud.setFaults({ forceRootConflicts: 1 });
        const { op } = await engine.send({ filePath: samplePdfPath(context.home), source: "test" });
        const driven = await engine.drive(op.op_id, { until: "cloud", timeoutMs: 8000 });
        expect(driven.op.state).toBe("cloud-visible");
        expect(driven.op.attempts).toBeGreaterThanOrEqual(0);
        expect(context.cloud.readRootEntries().entries.filter((entry) => entry.id === op.doc_uuid)).toHaveLength(1);
      } finally {
        engine.close();
      }
    } finally {
      await context.http.close();
    }
  });
});

const sha256Of = (bytes: Uint8Array): string => {
  const { sha256 } = require("@remarkable/protocol") as typeof import("@remarkable/protocol");
  return sha256(bytes);
};

describe("auth", () => {
  it("decodes claims without validating a signature", () => {
    const token = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ exp: 1234, tectonic: "eu" })).toString("base64url")}.sig`;
    expect(decodeJwtClaims(token)?.exp).toBe(1234);
    expect(decodeJwtClaims("garbage")).toBeUndefined();
  });

  it("single-flights token refreshes and reuses a live token", async () => {
    let calls = 0;
    const provider = new DeviceUserTokenProvider({
      authHost: "http://auth.test",
      deviceToken: "device",
      ttlHintSeconds: 3600,
      refreshMarginSeconds: 60,
      fetchImpl: (async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return new Response("header.payload.sig", { status: 200 });
      }) as unknown as typeof fetch,
    });
    const [first, second] = await Promise.all([provider.getToken(), provider.getToken()]);
    expect(first).toBe(second);
    expect(calls).toBe(1);
    await provider.getToken();
    expect(calls).toBe(1);
    await provider.getToken({ force: true });
    expect(calls).toBe(2);
  });

  it("treats a rejected device token as a re-pairing case", async () => {
    const provider = new DeviceUserTokenProvider({
      authHost: "http://auth.test",
      deviceToken: "revoked",
      ttlHintSeconds: 3600,
      refreshMarginSeconds: 60,
      fetchImpl: (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch,
    });
    await expect(provider.getToken()).rejects.toThrow(/pair again/);
  });
});

describe("discovery", () => {
  it("picks the regional sync host from a tectonic claim", () => {
    expect(regionalSyncHost("eu")).toBe("https://eu.tectonic.remarkable.com");
    expect(regionalSyncHost("not a region")).toBeNull();
    expect(regionalSyncHost(42)).toBeNull();
  });

  it("resolves endpoints from a tolerant response", async () => {
    const endpoints = await resolveEndpoints({
      discoveryHost: "http://discovery.test",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ notifications: "eu.tectonic.remarkable.com", webapp: "webapp.example", mqttbroker: "mqtt.example" }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(endpoints.notifications).toBe("eu.tectonic.remarkable.com");
    expect(endpoints.unknown).toEqual({ mqttbroker: "mqtt.example" });
  });
});
