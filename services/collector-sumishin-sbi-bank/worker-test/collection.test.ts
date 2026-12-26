import { env as bindings } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { SbiBankFailure, type MemberSession } from "../src/collection";
import * as providerLogin from "../../../packages/collection/src/provider-login";
import * as lease from "../../../packages/collection/src/schedule-lease";
import type { openSession, Visit } from "../src/browser";
import { persistSumishinSbiBankRun } from "../src/storage";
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
  signIn: async () => 0,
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
    const record = vi.spyOn(providerLogin, "recordProviderLogin");
    const launch = (...[browser, sign, beforeLogin]: Parameters<typeof openSession>) => {
      expect(browser).toBe(env.BROWSER);
      return launched().then((session) => ({
        ...session,
        signIn: async () => {
          expect(await sign(asked)).toEqual({
            credentialId: "aWQ",
            clientDataJSON: "c3ludGhldGlj",
            authenticatorData: "ZGF0YQ",
            signature: "c2ln",
            userHandle: "dXNlcg",
          });
          expect(record).not.toHaveBeenCalled();
          await beforeLogin();
          expect(record).toHaveBeenCalledWith(env.SCHEDULE_DB, "sumishin-sbi-bank", "netbk-web");
          return 0;
        },
      }));
    };
    // Each call to the vault takes a token, so one token is one call.
    const getToken = vi.fn(async () => "synthetic-token");
    const counted = { ...env, IDENTITY: { getToken } };
    expect((await alarmCollection(counted, false, { launch })).status).toBe("completed");
    expect(getToken).toHaveBeenCalledOnce();
    record.mockClear();
    const refused = { ...env, IDENTITY: identity("another-token") };
    const result = await alarmCollection(refused, false, { launch });
    expect(result.status).toBe("failed");
    expect((await terminalOf(result)).safeErrorCode).toBe("login-refused");
    expect(record).not.toHaveBeenCalled();
    record.mockRestore();
    expect(logged()).not.toMatch(/another-token|synthetic-token|c2ln/u);
  }));

test("nothing is signed or submitted once the time is up", () =>
  quietly(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const record = vi.spyOn(providerLogin, "recordProviderLogin");
    const getToken = vi.fn(async () => "synthetic-token");
    try {
      const launch = async (...[, sign, beforeLogin]: Parameters<typeof openSession>) => ({
        ...(await launched()),
        signIn: async () => {
          vi.setSystemTime(Date.now() + 240_000);
          await expect(beforeLogin()).rejects.toEqual(new SbiBankFailure("run-deadline"));
          await sign(asked);
          return 0;
        },
      });
      const late = { ...env, IDENTITY: { getToken } };
      const result = await alarmCollection(late, false, { launch });
      expect((await terminalOf(result)).safeErrorCode).toBe("run-deadline");
      expect(getToken).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    } finally {
      record.mockRestore();
      vi.useRealTimers();
    }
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
          return 0;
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

const COOKIES = [
  {
    name: "device",
    value: "synthetic-cookie",
    domain: ".netbk.co.jp",
    path: "/",
    secure: true,
    httpOnly: true,
    expires: 4_000_000_000,
  },
];
/** The owner passes the check of the first browser, and `next` is the second one's sign-in. */
const afterOwner = (
  next: () => Promise<number>,
  { took = 0, cookies = COOKIES as typeof COOKIES | "unread" } = {},
) => {
  const visits: Visit[] = [];
  const launch = async (...[, , , , visit = {}]: Parameters<typeof openSession>) => {
    visits.push(visit);
    const member = await launched();
    if (visit.cookies) return { ...member, signIn: next, balance: vi.fn() };
    const close = async () => visit.owner?.keep(cookies);
    const signIn = async () => {
      vi.setSystemTime(Date.now() + took);
      return took;
    };
    return { ...member, signIn, close };
  };
  return { launch, visits };
};

test("after the owner's check a new browser with its cookies signs in once", () =>
  quietly(async (logged) => {
    for (const [end, again] of [
      [async () => 0, "home"],
      [() => Promise.reject(new SbiBankFailure("verification-required")), "verification-required"],
    ] as const) {
      const order: string[] = [];
      const { launch, visits } = afterOwner(() => {
        order.push("again");
        return end();
      });
      const persist: typeof persistSumishinSbiBankRun = async (...run) => {
        const saved = await persistSumishinSbiBankRun(...run);
        order.push("stored");
        return saved;
      };
      const result = await alarmCollection(env, true, { launch, persist });
      expect(order).toEqual(["stored", "again"]);
      // The stored run does not depend on the second sign-in.
      expect(result.status).toBe("completed");
      expect((await terminalOf(result)).artifacts).toHaveLength(15);
      expect(visits).toEqual([
        { owner: { signal: expect.any(AbortSignal), keep: expect.any(Function) } },
        { cookies: COOKIES },
      ]);
      expect(logged()).toContain(`\\"again\\":\\"${again}\\"`);
    }
    expect(logged()).not.toContain("synthetic-cookie");
  }));

test("no second sign-in without the owner's check, on a schedule, late or without cookies", () =>
  quietly(async (logged) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const next = vi.fn(async () => 0);
      const scheduled = afterOwner(next);
      await alarmCollection(env, false, scheduled);
      expect(scheduled.visits).toEqual([{}]);
      for (const [how, reason] of [
        [{ took: 570_000 }, "skipped-late"],
        [{ cookies: [] }, "no-cookies"],
        [{ cookies: "unread" as const }, "cookies-unread"],
      ] as const) {
        const { launch, visits } = afterOwner(next, how as Parameters<typeof afterOwner>[1]);
        await alarmCollection(env, true, { launch });
        expect(visits).toHaveLength(1);
        expect(logged()).toContain(`\\"again\\":\\"${reason}\\"`);
      }
      expect(next).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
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
