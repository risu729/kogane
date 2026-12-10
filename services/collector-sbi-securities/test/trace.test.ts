// ADR 0135: every SBI request goes through the run's transport, so a failed
// passkey login leaves a `collector-trace` line naming its stage, operation,
// host and path, with the configured passkey material removed.
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { kebab } from "../src/transport";
import { readFileSync, readdirSync } from "node:fs";
import { callMts } from "../src/sbi";
import { fetchAssetHistory } from "../src/main-site";
import type { Transport } from "../src/transport";
import { alarmCollection } from "../src/worker";

afterEach(() => mock.restore());

const credential = {
  rpId: "sbisec.co.jp",
  origin: "https://login.sbisec.co.jp",
  credentialId: "b64.SyntheticCredentialId01",
  keyValue: "SyntheticKeyValue0123",
  userHandle: "b64.SyntheticUserHandle02",
  counter: 0,
};
const handshake = {
  publicKeyParam: "SyntheticPublicParam03",
  privateKeyPem: "-----BEGIN PRIVATE KEY-----\nSyntheticPem04\n-----END PRIVATE KEY-----",
};

test("a failed passkey entry is traced without the passkey or handshake material", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const capture = (line: unknown) => {
    try {
      lines.push(JSON.parse(String(line)) as Record<string, unknown>);
    } catch {
      /* Not a JSON line. */
    }
  };
  spyOn(console, "log").mockImplementation(capture);
  spyOn(console, "warn").mockImplementation(capture);
  spyOn(console, "error").mockImplementation(capture);
  // A transport error quoting configured material must lose it.
  spyOn(globalThis, "fetch").mockImplementation((async () => {
    throw new Error(
      `refused ${credential.keyValue} ${handshake.publicKeyParam} ${credential.credentialId} ${credential.userHandle} ${handshake.privateKeyPem}`,
    );
  }) as unknown as typeof fetch);
  const result = await alarmCollection(
    {
      COLLECTOR_SCHEMA_VERSION: "test",
      SBI_CREDENTIAL_JSON: JSON.stringify(credential),
      SBI_HANDSHAKE_KEY_JSON: JSON.stringify(handshake),
      DATA: new FakeR2Bucket(),
    } as unknown as Env,
    "0 21 * * *",
    0,
  );
  expect(result.status).not.toBe("success");
  const trace = lines.filter((line) => line.event === "collector-trace");
  expect(trace).toContainEqual(
    expect.objectContaining({
      source: "sbi-securities",
      stage: "domestic-collection",
      op: "passkey-login",
      kind: "http",
      host: "login.sbisec.co.jp",
      path: "/login/entry",
      queryKeys: ["channel", "pk", "ap"],
      message: "refused <secret> <secret> <secret> <secret> <secret>",
    }),
  );
  expect(trace).toContainEqual(
    expect.objectContaining({ stage: "foreign-collection", op: "passkey-login", kind: "http" }),
  );
  const text = JSON.stringify(trace);
  for (const secret of [
    credential.credentialId,
    credential.keyValue,
    credential.userHandle,
    handshake.publicKeyParam,
    "SyntheticPem04",
  ])
    expect(text).not.toContain(secret);
});

test("MTS codes and GraphQL operations become kebab-case operation names", () => {
  expect(kebab("F2631")).toBe("f2631");
  expect(kebab("GetSecuritiesBalanceList")).toBe("get-securities-balance-list");
  expect(kebab("GetForeignCashBalance")).toBe("get-foreign-cash-balance");
});

/** A transport that records what the code under test asked of it. */
function recording(answer: () => Response) {
  const calls = { ops: [] as string[], secrets: [] as string[], urls: [] as string[] };
  const transport: Transport = {
    fetch: async (input) => {
      calls.urls.push(String(input));
      return answer();
    },
    op: async (name, task) => {
      calls.ops.push(name);
      return task();
    },
    secret: (value) => calls.secrets.push(value),
  };
  return { calls, transport };
}

test("an MTS call is named by its code and registers the session id it is given", async () => {
  const header = Buffer.alloc(70, 0x20);
  header.write("SyntheticRotatedSessionId001", 6, "ascii");
  header.write("F2631", 34, "ascii");
  header.write("000000", 45, "ascii");
  const { calls, transport } = recording(() => new Response(header));
  await callMts(
    {
      sessionId: "SyntheticSessionId",
      branchCode: "000",
      accountNumber: "0000000",
      accountHash: "0".repeat(20),
      mtsBaseUrl: "https://mts.invalid/",
      transport,
    },
    "F2631",
  );
  expect(calls.ops).toEqual(["mts-f2631"]);
  expect(calls.urls).toEqual(["https://mts.invalid/mtsmobile/commgate"]);
  expect(calls.secrets).toContain("SyntheticRotatedSessionId001");
});

test("main-site requests go through the auth's transport", async () => {
  const { calls, transport } = recording(() => Response.json({}));
  await fetchAssetHistory({
    assetsUrl: "https://site.invalid/account/assets",
    cookies: [],
    transport,
  }).catch(() => undefined);
  expect(calls.urls).toEqual(["https://site.invalid/account/api/assets/valuations"]);
});

test("no source file but the transport and the Worker entry calls the global fetch", () => {
  const offenders = readdirSync(new URL("../src/", import.meta.url))
    .filter((name) => name.endsWith(".ts") && name !== "transport.ts" && name !== "worker.ts")
    .filter((name) =>
      /(?<![.\w])fetch\(/u.test(readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8")),
    );
  expect(offenders).toEqual([]);
});
