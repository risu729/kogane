import { env as bindings } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { SbiBankFailure, type MemberSession } from "../src/collection";
import * as lease from "../../../packages/collection/src/schedule-lease";
import type { openSession } from "../src/browser";
import worker, { alarmCollection } from "../src/worker";
import { balanceAnswer, monthAnswer, pointsAnswer } from "../test/bank";

/** The token binding has no local form here; the vault of vitest.config.ts accepts this one. */
const identity = (token: string): OidcTokenBinding => ({ getToken: async () => token });
const env: Env = { ...bindings, IDENTITY: identity("synthetic-token") };
const asked = {
  origin: "https://www.netbk.co.jp",
  request: { challenge: "c3ludGhldGlj", rpId: "netbk.co.jp", allowCredentials: [] },
};

const launched = async (): Promise<MemberSession> => ({
  signIn: async () => {},
  balance: async () => ({ query: {}, body: balanceAnswer() }),
  async *months(wanted) {
    for (const month of wanted) {
      const dspYearMonth = month.replace("-", "");
      const query = { acctBusPdCode: "0101001", crncyCode: "01", dspYearMonth, scStartKey: "" };
      yield { month, answer: { query, body: monthAnswer(dspYearMonth) } };
    }
  },
  points: async () => ({ query: {}, body: pointsAnswer() }),
  close: async () => {},
});
async function terminalOf(result: { runIds: string[] }) {
  const terminal = await readTerminal(env.DATA, "sumishin-sbi-bank", result.runIds[0]!);
  if (terminal.outcome !== "found") throw new Error("missing-terminal");
  return terminal.manifest;
}
async function quietly<T>(task: (logged: () => string) => Promise<T>) {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    return await task(() => traceText([JSON.stringify(logs.mock.calls)]));
  } finally {
    logs.mockRestore();
  }
}

test("the health response carries no binding", async () => {
  const get = (query = "") => worker.fetch(new Request("https://worker.test/health" + query), env);
  expect(await (await get()).json()).toEqual({
    ok: true,
    source: "sumishin-sbi-bank",
    schemaVersion: "sumishin-sbi-bank-collector-v1",
    releaseSha: "0".repeat(40),
  });
  expect((await get("?collect=true")).status).toBe(404);
});

test("stores a verifiable run of the months asked for, and logs no value", () =>
  quietly(async (logged) => {
    const recent = await alarmCollection(env, false, { launch: launched });
    expect(recent).toMatchObject({ status: "completed", failureCode: null });
    const manifest = await terminalOf(recent);
    expect(manifest).toMatchObject({
      producer: "collector-sumishin-sbi-bank",
      providerOutcome: "success",
    });
    expect(manifest.artifacts).toHaveLength(5);
    await verifyReferencedObjects(env.DATA, manifest);
    const whole = await terminalOf(await alarmCollection(env, true, { launch: launched }));
    expect(whole.artifacts).toHaveLength(15);
    // Run ids are random hexadecimal, so they can hold any short amount by chance.
    const log = logged().replaceAll(manifest.runId, "").replaceAll(whole.runId, "");
    expect(log).toContain('\\"activityCount\\":13');
    expect(log).not.toMatch(/12,?300|架空|9900000001|activity:JPY/u);
  }));

test("the vault signs what the page asks, and its refusal is the run's reason", () =>
  quietly(async (logged) => {
    const launch = (...[browser, sign]: Parameters<typeof openSession>) => {
      expect(browser).toBe(env.BROWSER);
      return launched().then((session) => ({
        ...session,
        signIn: async () =>
          expect(await sign(asked)).toEqual({
            credentialId: "aWQ",
            clientDataJSON: "c3ludGhldGlj",
            authenticatorData: "ZGF0YQ",
            signature: "c2ln",
            userHandle: "dXNlcg",
          }),
      }));
    };
    expect((await alarmCollection(env, false, { launch })).status).toBe("completed");
    const refused = { ...env, IDENTITY: identity("another-token") };
    const result = await alarmCollection(refused, false, { launch });
    expect(result.status).toBe("failed");
    expect((await terminalOf(result)).safeErrorCode).toBe("login-refused");
    expect(logged()).not.toMatch(/another-token|synthetic-token|c2ln/u);
  }));

test("nothing is signed once the lease is lost", () =>
  quietly(async () => {
    const getToken = vi.fn(async () => "synthetic-token");
    const controller = new AbortController();
    const spy = vi
      .spyOn(lease, "withCollectionLease")
      .mockImplementation((async (
        _env: unknown,
        _source: unknown,
        run: (signal: AbortSignal) => Promise<unknown>,
      ) => run(controller.signal)) as never);
    try {
      const launch = vi.fn(async (...[, sign]: Parameters<typeof openSession>) => ({
        ...(await launched()),
        signIn: async () => {
          controller.abort(new Error("lease-lost"));
          await sign(asked);
        },
      }));
      await alarmCollection({ ...env, IDENTITY: { getToken } }, false, { launch });
      expect(launch).toHaveBeenCalledOnce();
      expect(getToken).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  }));

test("a sign-in that needs a code fails the run under its own reason", () =>
  quietly(async (logged) => {
    const signIn = async () => {
      throw new SbiBankFailure("verification-required");
    };
    const result = await alarmCollection(env, false, {
      launch: async () => ({ ...(await launched()), signIn }),
    });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({
      providerOutcome: "failed",
      safeErrorCode: "verification-required",
    });
    expect(manifest.artifacts).toHaveLength(0);
    expect(logged()).toContain("verification-required");
  }));

test("a write failure yields no reference to an unwritten terminal", async () => {
  const persist = async () => {
    throw new Error("private");
  };
  expect(await alarmCollection(env, false, { launch: launched, persist })).toEqual({
    status: "failed",
    runIds: [],
    failureCode: "collection_failed",
  });
});
