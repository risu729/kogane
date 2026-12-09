// ADR 0135: a collection run writes one `collector-trace` line per gateway
// request, under the diagnostic stage it belongs to, and no line carries the
// session's cookies or secure key.
import { env, applyD1Migrations, runInDurableObject, type D1Migration } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { encryptSession } from "../src/crypto";
import type { SessionMaterial } from "../src/types";

const testEnv = env as Env & { SCHEDULE_TEST_MIGRATIONS: D1Migration[] };
beforeEach(async () => {
  await applyD1Migrations(testEnv.SCHEDULE_DB, testEnv.SCHEDULE_TEST_MIGRATIONS);
});
afterEach(() => vi.restoreAllMocks());

const session: SessionMaterial = {
  cookies: {
    vctBffSid: "SyntheticBffSid0001",
    jSessionId: "SyntheticJSession0002",
    awsAlbApp: ["SyntheticApp0", "SyntheticApp1", "SyntheticApp2", "SyntheticApp3"],
    awsAlb: "SyntheticAlb0003",
    awsAlbCors: "SyntheticCors0004",
  },
  secureKey: "SyntheticSecureKey0005",
};

test("a failed gateway read is traced under its stage without session material", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const capture = (value: unknown) => {
    try {
      lines.push(JSON.parse(String(value)) as Record<string, unknown>);
    } catch {
      /* Not a JSON log line. */
    }
  };
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  // A transport error quoting the session's secure key and a cookie must lose both.
  vi.spyOn(globalThis, "fetch").mockRejectedValue(
    new Error(`refused ${session.secureKey} ${session.cookies.vctBffSid}`),
  );
  const stub = env.SESSION_STATE.getByName(`trace-${crypto.randomUUID()}`);
  const summary = await runInDurableObject(stub, async (instance, state) => {
    const bindings = (instance as unknown as { env: Env }).env;
    const original = bindings.SESSION_ENCRYPTION_KEY;
    bindings.SESSION_ENCRYPTION_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
    try {
      await state.storage.put(
        "session",
        await encryptSession(session, bindings.SESSION_ENCRYPTION_KEY),
      );
      return await instance.runCollection();
    } finally {
      bindings.SESSION_ENCRYPTION_KEY = original;
    }
  });
  expect(summary.status).toBe("failed");
  const trace = lines.filter((line) => line.event === "collector-trace");
  expect(trace).toContainEqual(
    expect.objectContaining({
      source: "sbi-vc-trade",
      stage: "gateway-cash-balances",
      kind: "http",
      method: "POST",
      host: "simple.sbivc.co.jp",
      path: "/api/cccmdipresen/gw/trade",
      message: "refused <secret> <secret>",
    }),
  );
  const text = JSON.stringify(trace);
  for (const secret of [session.secureKey, ...Object.values(session.cookies).flat()])
    expect(text).not.toContain(secret);
});
