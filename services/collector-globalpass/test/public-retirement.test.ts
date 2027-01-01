import { expect, test } from "bun:test";
import worker from "../src/worker";

const retired = [
  "/trigger",
  "/trigger?mode=backfill",
  "/browser-probe",
  "/container-probe",
  "/container-stop",
  "/latest-manifest",
];
// Synthetic old bearer, spoofed Access headers, and RPC-shaped URLs cannot
// make public HTTP reach an environment binding, provider, or private RPC.
for (const path of [...retired, "/runOperation", "/runScheduled", "/rpc", "/alarmCollection"]) {
  for (const method of ["GET", "POST", "PUT", "DELETE", "OPTIONS"]) {
    for (const bearer of [null, "wrong-token", "formerly-valid-token"]) {
      test(`retired public route ${method} ${path}, bearer=${bearer ?? "missing"}`, async () => {
        let reads = 0;
        const bindings = new Proxy(
          {},
          {
            get() {
              reads++;
              throw Error("private-environment-must-not-be-read");
            },
          },
        );
        const headers: Record<string, string> = {
          "cf-access-jwt-assertion": "synthetic-forged-assertion",
          "cf-access-authenticated-user-email": "synthetic@example.invalid",
        };
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        const request = new Request(`https://collector.invalid${path}`, {
          method,
          headers,
          ...(method === "GET"
            ? {}
            : {
                body: JSON.stringify({
                  version: "kogane-collector-operation-v1",
                  action: "collect",
                }),
              }),
        });
        const fetch = worker.fetch as unknown as (
          request: Request,
          env: object,
          ctx: object,
        ) => Promise<Response>;
        const response = await fetch(request, bindings, {});
        expect(response.status).toBe(404);
        expect(await response.text()).toBe('{"error":"Not found"}');
        expect(reads).toBe(0);
      });
    }
  }
}

// Until its removal, this answered an upgrade request with the right token.
test("the public relay is gone, also for an upgrade request with a token", async () => {
  let reads = 0;
  const bindings = new Proxy(
    {},
    {
      get() {
        reads++;
        throw Error("private-environment-must-not-be-read");
      },
    },
  );
  const fetch = worker.fetch as unknown as (
    request: Request,
    env: object,
    ctx: object,
  ) => Promise<Response>;
  for (const bearer of [undefined, "synthetic-relay-token-".repeat(3)]) {
    const response = await fetch(
      new Request("https://collector.invalid/tcp?host=www.debit.vpass.ne.jp&port=443", {
        headers: {
          upgrade: "websocket",
          ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        },
      }),
      bindings,
      {},
    );
    expect(response.status).toBe(404);
  }
  expect(reads).toBe(0);
});
