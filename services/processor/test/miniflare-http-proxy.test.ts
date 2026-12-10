import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { Miniflare, Request as MiniflareRequest, convertV4MiniflareOptions } from "miniflare";
import { miniflareHttpProxyGuarded } from "./miniflare-http-proxy.ts";

test("Miniflare captures the locked Undici Request after the HTTP guard", () => {
  const require = createRequire(import.meta.url);
  const undici = require("undici") as { Request: typeof Request };
  // A mixed bootstrap lets the guard replace fetch while Miniflare's Request
  // still extends Bun's previous class; locked fetch then rejects that object.
  const request = new MiniflareRequest("https://example.test/transport-bootstrap");
  expect(miniflareHttpProxyGuarded()).toBe(true);
  expect(request instanceof undici.Request).toBe(true);
});

function startRuntime(): Miniflare {
  return new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: `export default {
        fetch(request) {
          return Response.json({
            url: request.url,
            connection: request.headers.get("connection"),
          });
        },
      };`,
      compatibilityDate: "2026-09-07",
      r2Buckets: ["EVIDENCE"],
    }),
  );
}

test("Miniflare's dispatcher preserves the original URL", async () => {
  expect(miniflareHttpProxyGuarded()).toBe(true);
  const mf = startRuntime();
  try {
    // Bun's built-in undici silently bypassed this dispatcher in Miniflare
    // 5.20260831.0-alpha: before the guard, the Worker saw 127.0.0.1.
    // The connection header is not checked: that version set reset=true
    // (connection: close), while 5.20261207.0 sets reset=false and
    // idempotent=false, so runtime connections stay alive without retries.
    const url = "http://pipeline.internal/transport-check?synthetic=true";
    const response = await mf.dispatchFetch(url);
    expect(((await response.json()) as { url: string }).url).toBe(url);
  } finally {
    await mf.dispose();
  }
});

test("a live R2 proxy remains usable after a separate runtime is disposed", async () => {
  const live = startRuntime();
  const separate = startRuntime();
  let separateDisposed = false;
  try {
    const bucket = await live.getR2Bucket("EVIDENCE");
    await bucket.put("before", "synthetic-before");
    const otherBucket = await separate.getR2Bucket("EVIDENCE");
    await otherBucket.put("other", "synthetic-other");
    await separate.dispose();
    separateDisposed = true;
    // The failing CI scenario resumes the shared fixture after disposing a
    // locally scoped runtime. No retry, delay, or replacement fixture is used.
    await bucket.put("after", "synthetic-after");
    expect(await (await bucket.get("before"))?.text()).toBe("synthetic-before");
    expect(await (await bucket.get("after"))?.text()).toBe("synthetic-after");
  } finally {
    await live.dispose();
    if (!separateDisposed) await separate.dispose();
  }
});
