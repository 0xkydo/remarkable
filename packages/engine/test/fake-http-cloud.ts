import { createServer, type Server } from "node:http";
import { RootConflictError, crc32c, crc32cBase64, sha256 } from "@remarkable/protocol";
import type { FixtureCloud } from "../src/transport/fixture.js";

export interface FakeHttpCloud {
  url: string;
  tokenRequests: number;
  /** requests that arrived without a bearer token */
  unauthorized: number;
  forceUnauthorizedOnce: () => void;
  requireHashMismatchOnce: () => void;
  close: () => Promise<void>;
}

const jwt = (expiresInSeconds: number): string => {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expiresInSeconds, tectonic: "eu" })).toString("base64url");
  return `${header}.${payload}.signature`;
};

/**
 * Speaks the documented HTTP shape over a local socket and delegates to the
 * deterministic fake cloud. This is how the live adapter's request/response
 * handling is tested without any account or network.
 */
export function startFakeHttpCloud(cloud: FixtureCloud): Promise<FakeHttpCloud> {
  let tokenRequests = 0;
  let unauthorized = 0;
  let unauthorizedOnce = false;
  let hashMismatchOnce = false;
  const validToken = jwt(3600);

  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);

    if (request.method === "POST" && url.pathname === "/token/json/2/user/new") {
      tokenRequests += 1;
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end(validToken);
      return;
    }

    const authorization = request.headers["authorization"];
    if (authorization !== `Bearer ${validToken}` || unauthorizedOnce) {
      unauthorizedOnce = false;
      unauthorized += 1;
      response.writeHead(401);
      response.end("unauthorized");
      return;
    }

    try {
      if (request.method === "GET" && url.pathname === "/sync/v4/root") {
        const pointer = await cloud.readRoot();
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ hash: pointer.hash, generation: pointer.generation, schemaVersion: pointer.schemaVersion }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/sync/v3/root") {
        const pointer = await cloud.readRoot();
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ hash: pointer.hash, generation: pointer.generation, schemaVersion: pointer.schemaVersion }));
        return;
      }
      if (url.pathname.startsWith("/sync/v3/files/")) {
        const hash = url.pathname.slice("/sync/v3/files/".length);
        const fileName = String(request.headers["rm-filename"] ?? `${hash}.blob`);
        if (request.method === "GET") {
          try {
            const bytes = await cloud.readBlob(hash, fileName);
            const payload = hashMismatchOnce ? Buffer.concat([Buffer.from(bytes), Buffer.from("x")]) : Buffer.from(bytes);
            hashMismatchOnce = false;
            response.writeHead(200, { "Content-Type": "application/octet-stream" });
            response.end(payload);
          } catch {
            response.writeHead(404);
            response.end("not found");
          }
          return;
        }
        if (request.method === "PUT") {
          const header = String(request.headers["x-goog-hash"] ?? "");
          const expected = crc32cBase64(new Uint8Array(body));
          if (header !== `crc32c=${expected}`) {
            response.writeHead(400);
            response.end("bad crc32c");
            return;
          }
          if (sha256(new Uint8Array(body)) !== hash) {
            response.writeHead(400);
            response.end("address mismatch");
            return;
          }
          await cloud.writeBlob(hash, fileName, new Uint8Array(body));
          response.writeHead(200);
          response.end();
          return;
        }
      }
      if (request.method === "POST" && url.pathname === "/sync/v3/check-files") {
        const parsed = JSON.parse(body.toString("utf8")) as { files?: string[] };
        const missing = await cloud.missingBlobs(parsed.files ?? []);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ missingFiles: missing }));
        return;
      }
      if (request.method === "PUT" && url.pathname === "/sync/v3/root") {
        const parsed = JSON.parse(body.toString("utf8")) as { hash: string; generation: number; broadcast: boolean };
        const pointer = await cloud.commitRoot({ hash: parsed.hash, generation: parsed.generation, broadcast: parsed.broadcast });
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ hash: pointer.hash, generation: pointer.generation }));
        return;
      }
      response.writeHead(404);
      response.end("no route");
    } catch (error) {
      if (error instanceof RootConflictError) {
        response.writeHead(412);
        response.end("generation moved");
        return;
      }
      response.writeHead(500);
      response.end(error instanceof Error ? error.message : String(error));
    }
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        get tokenRequests() {
          return tokenRequests;
        },
        get unauthorized() {
          return unauthorized;
        },
        forceUnauthorizedOnce: () => {
          unauthorizedOnce = true;
        },
        requireHashMismatchOnce: () => {
          hashMismatchOnce = true;
        },
        close: () => new Promise<void>((closed) => server.close(() => closed())),
      });
    });
  });
}

export { crc32c };
