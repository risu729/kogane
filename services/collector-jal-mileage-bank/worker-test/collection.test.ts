import { env as bindings } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { jmbActivityTable, jmbFixture } from "../../../packages/parsers/test/jmb-fixture";
import type { openSession } from "../src/browser";
import * as lease from "../../../packages/collection/src/schedule-lease";
import { JmbFailure } from "../src/collection";
import worker, { alarmCollection } from "../src/worker";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";

/** The token binding has no local form here; the vault of vitest.config.ts accepts this one. */
const identity = (token: string): OidcTokenBinding => ({ getToken: async () => token });
const env: Env = { ...bindings, IDENTITY: identity("synthetic-token") };

const launched = async () => ({
  signIn: async () => {},
  read: async (): Promise<unknown> => jmbFixture(),
  readActivity: async (whole: boolean): Promise<unknown> => jmbActivityTable(whole),
  close: async () => {},
});
async function terminalOf(result: { runIds: string[] }) {
  const terminal = await readTerminal(env.DATA, "jal-mileage-bank", result.runIds[0]!);
  if (terminal.outcome !== "found") throw new Error("missing-jmb-terminal");
  return terminal.manifest;
}

test("the health response carries no binding or credential", async () => {
  const get = (query = "") => worker.fetch(new Request("https://worker.test/health" + query), env);
  expect(await (await get()).json()).toEqual({
    ok: true,
    source: "jal-mileage-bank",
    schemaVersion: "jal-mileage-bank-collector-v1",
    releaseSha: "0".repeat(40),
  });
  expect((await get("?collect=true")).status).toBe(404);
});

test("stores a verifiable balance and the months asked for, and logs no value", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2096-03-01T00:00:00.000Z") });
  try {
    const result = await alarmCollection(env, false, { launch: launched });
    expect(result).toMatchObject({ status: "completed", failureCode: null });
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({
      source: "jal-mileage-bank",
      producer: "collector-jal-mileage-bank",
      providerOutcome: "success",
    });
    expect(manifest.artifacts).toHaveLength(4);
    await verifyReferencedObjects(env.DATA, manifest);
    expect(JSON.stringify(logs.mock.calls)).toContain('\\"activityCount\\":3');
    const whole = await terminalOf(await alarmCollection(env, true, { launch: launched }));
    expect(whole.artifacts).toHaveLength(14);
    // A run ID is random hex, so it can hold the digits of the balance by chance.
    const printed = traceText([JSON.stringify(logs.mock.calls)])
      .replaceAll(manifest.runId, "")
      .replaceAll(whole.runId, "");
    expect(printed).not.toMatch(/900.?000.?001|1,?200|架空|AA0001|96\/0|2096-02|miles-activity:/u);
  } finally {
    vi.useRealTimers();
    logs.mockRestore();
  }
});

test("an activity that can't be read leaves the balance in a partial run", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, false, {
      launch: async () => ({ ...(await launched()), readActivity: async () => null }),
    });
    expect(result).toMatchObject({ status: "completed", failureCode: null });
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({ providerOutcome: "partial" });
    expect(manifest.artifacts.map(({ artifactKey }) => artifactKey)).toEqual([
      "miles-balance.json",
    ]);
    expect(JSON.stringify(logs.mock.calls)).toContain(
      '\\"activityErrors\\":[\\"activity-unsupported\\"]',
    );
  } finally {
    logs.mockRestore();
  }
});

test("a sign-in that needs a code fails the run under its own reason", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, false, {
      launch: async () => ({
        ...(await launched()),
        signIn: async () => {
          throw new JmbFailure("verification-required");
        },
        close: async () => {
          throw new Error("synthetic");
        },
      }),
    });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({
      providerOutcome: "failed",
      safeErrorCode: "verification-required",
    });
    expect(manifest.artifacts).toHaveLength(0);
    expect(manifest.reports.map((row) => row.safeErrorCode)).toContain("browser-close-failed");
    expect(JSON.stringify(logs.mock.calls)).toContain("verification-required");
  } finally {
    logs.mockRestore();
  }
});

test("the vault gives the member number and signs what the page asks", async () => {
  const launch = vi.fn(launched);
  expect((await alarmCollection(env, false, { launch })).status).toBe("completed");
  expect(launch).toHaveBeenCalledOnce();
  const [browser, { memberNumber, sign }] = launch.mock.calls[0] as unknown as Parameters<
    typeof openSession
  >;
  expect([browser, memberNumber]).toEqual([env.BROWSER, "900-000 001"]);
  const origin = "https://jallogin.jal.co.jp";
  const ask = (rpId: string) =>
    sign({ origin, request: { challenge: "c3ludGhldGlj", rpId, allowCredentials: [] } });
  expect(await ask("jallogin.jal.co.jp")).toEqual({
    credentialId: "aWQ",
    clientDataJSON: "c3ludGhldGlj",
    authenticatorData: "ZGF0YQ",
    signature: "c2ln",
    userHandle: "dXNlcg",
  });
  await expect(ask("example.invalid")).rejects.toEqual(new JmbFailure("login-refused"));
});

test("nothing is signed once the lease is lost", async () => {
  let asked = 0;
  const identity: OidcTokenBinding = {
    getToken: async () => {
      asked++;
      return "synthetic-token";
    },
  };
  const lost = new Error("lease-lost");
  const spy = vi.spyOn(lease, "withCollectionLease").mockImplementation((async (
    _env: unknown,
    _source: unknown,
    run: (signal: AbortSignal) => Promise<unknown>,
  ) => {
    const controller = new AbortController();
    abort = () => controller.abort(lost);
    return run(controller.signal);
  }) as never);
  let abort = () => {};
  try {
    const launch = vi.fn(async (...[, { sign }]: Parameters<typeof openSession>) => ({
      ...(await launched()),
      signIn: async () => {
        abort();
        const request = { challenge: "c3ludGhldGlj", rpId: "jallogin.jal.co.jp" };
        await sign({
          origin: "https://jallogin.jal.co.jp",
          request: { ...request, allowCredentials: [] },
        });
      },
    }));
    await alarmCollection({ ...env, IDENTITY: identity }, false, { launch });
    expect(launch).toHaveBeenCalledOnce();
    // The read of the member number asked for the only token.
    expect(asked).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

test("a member number that is not given starts no browser and leaves a failed run", async () => {
  const launch = vi.fn(launched);
  const refused = { ...env, IDENTITY: identity("another-token") };
  const result = await alarmCollection(refused, false, { launch });
  expect(result.status).toBe("failed");
  expect(launch).not.toHaveBeenCalled();
  const manifest = await terminalOf(result);
  expect(manifest.safeErrorCode).toBe("login-refused");
  expect(manifest.artifacts).toHaveLength(0);
});

test("a write failure yields no reference to an unwritten terminal", async () => {
  const result = await alarmCollection(env, false, {
    launch: launched,
    persist: async () => {
      throw new Error("private");
    },
  });
  expect(result).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
});
