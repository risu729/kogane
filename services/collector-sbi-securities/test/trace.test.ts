// ADR 0135: every SBI request goes through the run's transport, so a failed
// passkey login leaves a `collector-trace` line naming its stage, operation,
// host and path, with the configured passkey material removed.
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import * as lease from "../../../packages/collection/src/schedule-lease";
import { ASSERTION, passkeyBindings } from "../../../packages/collection/test/login-fixture";
import { passkeySite } from "./passkey-fixture";
import { kebab } from "../src/transport";
import { readFileSync, readdirSync } from "node:fs";
import { callMts } from "../src/sbi";
import { fetchAssetHistory } from "../src/main-site";
import type { Transport } from "../src/transport";
import { alarmCollection } from "../src/worker";

afterEach(() => mock.restore());

const handshake = {
  publicKeyParam: "SyntheticPublicParam03",
  privateKeyPem: "-----BEGIN PRIVATE KEY-----\nSyntheticPem04\n-----END PRIVATE KEY-----",
};

/** One run against `site`, with its trace lines. */
async function run(site: typeof fetch, vault: object = passkeyBindings()) {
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
  spyOn(globalThis, "fetch").mockImplementation(site);
  const data = new FakeR2Bucket();
  const result = await alarmCollection(
    {
      COLLECTOR_SCHEMA_VERSION: "test",
      SBI_HANDSHAKE_KEY_JSON: JSON.stringify(handshake),
      DATA: data,
      ...vault,
    } as unknown as Env,
    "0 21 * * *",
    0,
  );
  return { data, lines, result, trace: lines.filter((line) => line.event === "collector-trace") };
}

test("a failed passkey login is traced without the signature or handshake material", async () => {
  // A transport error quoting secret material must lose it.
  const { result, trace } = await run(
    passkeySite(() => {
      throw new Error(
        `refused ${ASSERTION.signature} ${handshake.publicKeyParam} ${ASSERTION.credentialId} ${ASSERTION.userHandle} ${handshake.privateKeyPem}`,
      );
    }),
  );
  expect(result.status).not.toBe("success");
  expect(trace).toContainEqual(
    expect.objectContaining({
      source: "sbi-securities",
      stage: "domestic-collection",
      op: "passkey-login",
      kind: "http",
      host: "login.sbisec.co.jp",
      path: "/fido2/auth",
      queryKeys: ["cccid"],
      message: "refused <secret> <secret> <secret> <secret> <secret>",
    }),
  );
  expect(trace).toContainEqual(
    expect.objectContaining({ stage: "foreign-collection", op: "passkey-login", kind: "http" }),
  );
  const text = JSON.stringify(trace);
  for (const secret of [
    ...Object.values(ASSERTION as unknown as Record<string, string>),
    handshake.publicKeyParam,
    "SyntheticPem04",
  ])
    expect(text).not.toContain(secret);
});

test("a run that the vault refuses submits nothing and stores the vault's code", async () => {
  let submitted = 0;
  let asked = 0;
  const { data, lines, result } = await run(
    passkeySite(() => {
      submitted += 1;
      return new Response(null, { status: 403 });
    }),
    // A second login of this run would get a signature.
    passkeyBindings(() =>
      asked++ === 0 ? { status: "refused" } : { status: "ok", assertion: ASSERTION },
    ),
  );
  expect(result.status).toBe("failed");
  expect(submitted).toBe(0);
  expect(asked).toBe(1);
  expect(lines.map((line) => line.event)).not.toContain("provider-login-unrecorded");
  const terminal = [...data.entries].find(([key]) => key.endsWith("/terminal.json"))![1];
  expect(JSON.parse(new TextDecoder().decode(terminal.bytes))).toMatchObject({
    providerOutcome: "failed",
    safeErrorCode: "login-refused",
  });
});

test("a lease that ends during the signature stores nothing and asks for no second one", async () => {
  const reason = new lease.CollectionLeaseAbort("collection_deadline_exceeded");
  const controller = new AbortController();
  spyOn(lease, "withCollectionLease").mockImplementation((async (
    _env: unknown,
    _source: unknown,
    work: (signal: AbortSignal) => Promise<unknown>,
  ) => work(controller.signal)) as never);
  let asked = 0;
  const { data, result } = await run(
    passkeySite(() => new Response(null, { status: 403 })),
    passkeyBindings(() => {
      asked += 1;
      controller.abort(reason);
      return new Promise(() => {});
    }),
  );
  expect(result).toMatchObject({ failureCode: "collection_deadline_exceeded" });
  expect(asked).toBe(1);
  expect(data.entries.size).toBe(0);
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
