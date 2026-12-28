import http from "node:http";
import { pathToFileURL } from "node:url";
import { checkRelay, publicFailure, runBrowserCollection, validateRequest } from "./browser.mjs";
import { validRelayAccess } from "./relay-access.mjs";

// Most of it is the list of the stored eStatements, 80 bytes each.
const MAX_REQUEST_BYTES = 256 * 1024;
export function createServer(collect = runBrowserCollection, check = checkRelay) {
  let active = false;
  return http.createServer(async (request, response) => {
    const send = (status, value) => {
      response.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(value));
    };
    if (request.method === "GET" && request.url === "/health") {
      send(200, {
        status: "ready",
        // Set by the platform: where it placed this container.
        location: process.env.CLOUDFLARE_LOCATION ?? null,
        region: process.env.CLOUDFLARE_REGION ?? null,
        country: process.env.CLOUDFLARE_COUNTRY_A2 ?? null,
      });
      return;
    }
    const isRelayCheck = request.method === "POST" && request.url === "/relay-check";
    if (!isRelayCheck && (request.method !== "POST" || request.url !== "/collect")) {
      send(404, { status: "failed", reason: "not-found" });
      return;
    }
    if (active) {
      send(409, { status: "failed", reason: "busy" });
      return;
    }
    active = true;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) {
          send(413, { status: "failed", reason: "invalid-request" });
          return;
        }
        chunks.push(chunk);
      }
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!isRelayCheck) validateRequest(value);
        else if (!validRelayAccess(value)) throw new Error("invalid-request");
      } catch {
        send(400, { status: "failed", reason: "invalid-request" });
        return;
      }
      if (isRelayCheck) {
        send(200, await check(value));
        return;
      }
      const result = await collect(value);
      send(result.status === "success" ? 200 : 503, result);
    } catch (error) {
      send(503, publicFailure(error));
    } finally {
      active = false;
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createServer();
  server.requestTimeout = 200_000;
  server.headersTimeout = 10_000;
  server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
  // Node is PID 1 here, and the kernel ignores a SIGTERM that PID 1 does not
  // handle: without this, a container whose run died never stops when idle and
  // holds the one instance the next run needs.
  // A rollout or host maintenance sends it too. A rollout also ended a browser in
  // the middle of a collection, so it waits (activeGracePeriod in the config).
  process.once("SIGTERM", () => server.close(() => process.exit(0)));
}
