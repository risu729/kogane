import { applyD1Migrations, env as testEnv, type D1Migration } from "cloudflare:test";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { SbiBankFailure, type MemberSession } from "../src/collection";
import * as providerLogin from "../../../packages/collection/src/provider-login";
import * as lease from "../../../packages/collection/src/schedule-lease";
import type { openSession, Visit } from "../src/browser";
import { saveCookies } from "../src/cookies";
import worker, { alarmCollection } from "../src/worker";
import { balanceAnswer, monthAnswer, pointsAnswer } from "../test/bank";

/** The token binding has no local form here; the vault of vitest.config.ts accepts this one. */
const identity = (token: string): OidcTokenBinding => ({ getToken: async () => token });
const bindings = testEnv as Env & { MIGRATIONS: D1Migration[] };
const env: Env = { ...bindings, IDENTITY: identity("synthetic-token") };
beforeAll(() => applyD1Migrations(env.SCHEDULE_DB, bindings.MIGRATIONS));
/** The bank knows the browser, except where a test says otherwise. */
beforeEach(async () => expect(await saveCookies(env, COOKIES)).toBe(true));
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
      const launch = vi.fn(async (...[, sign, , , visit]: Parameters<typeof openSession>) => ({
        ...(await launched()),
        close: async () => visit.keep(COOKIES),
        signIn: async () => {
          controller.abort(new Error("lease-lost"));
          await sign(asked);
          return 0;
        },
      }));
      const stored = await sealed();
      await alarmCollection({ ...env, IDENTITY: { getToken } }, false, { launch });
      expect(launch).toHaveBeenCalledOnce();
      expect(getToken).not.toHaveBeenCalled();
      // Another run can hold the lease by now, so its cookies stay.
      expect(await sealed()).toBe(stored);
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
/** Every visit, and a browser that leaves these cookies. */
const leaving = (left: typeof COOKIES | "unread" | undefined) => {
  const visits: Visit[] = [];
  const launch = async (...[, , , , visit]: Parameters<typeof openSession>) => {
    visits.push(visit);
    return { ...(await launched()), close: async () => void (left && (await visit.keep(left))) };
  };
  return { launch, visits };
};
const store = (value: string) =>
  env.SCHEDULE_DB.prepare("UPDATE collector_browser_cookies SET sealed=?").bind(value).run();
/** The cookies under the right key, but bound to another source. */
async function sealedElsewhere() {
  const raw = Buffer.from(env.COOKIE_KEY, "base64");
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = new Uint8Array(12);
  const additionalData = new TextEncoder().encode("kogane-browser-cookies-v1:another-bank");
  const text = new TextEncoder().encode(JSON.stringify(COOKIES));
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, text);
  return Buffer.concat([iv, new Uint8Array(body)]).toString("base64");
}
const sealed = () =>
  env.SCHEDULE_DB.prepare("SELECT sealed FROM collector_browser_cookies").first<string>("sealed");

test("the cookies the owner's run leaves open the next scheduled run", () =>
  quietly(async (logged) => {
    await env.SCHEDULE_DB.exec("DELETE FROM collector_browser_cookies");
    const first = leaving(COOKIES);
    expect((await alarmCollection(env, true, first)).status).toBe("completed");
    expect(first.visits).toEqual([{ keep: expect.any(Function), owner: expect.any(AbortSignal) }]);
    const before = await sealed();
    const next = leaving([{ ...COOKIES[0]!, value: "synthetic-renewed" }]);
    expect((await alarmCollection(env, false, next)).status).toBe("completed");
    expect(next.visits).toEqual([{ keep: expect.any(Function), cookies: COOKIES }]);
    expect(await sealed()).not.toBe(before);
    for (const text of [before, atob(before!), logged()])
      expect(text).not.toMatch(/synthetic|device|netbk\.co/u);
    // What is not read, or not there, does not replace what is stored.
    for (const left of ["unread" as const, [], undefined]) {
      const run = leaving(left);
      await alarmCollection(env, false, run);
      expect(run.visits[0]!.cookies![0]!.value).toBe("synthetic-renewed");
    }
    expect(logged()).toContain('\\"cookiesLoaded\\":\\"loaded\\",\\"cookiesSaved\\":false');
  }));

test("a scheduled run without usable cookies signs nothing, and the owner's run goes on", () =>
  quietly(async () => {
    const other = Buffer.alloc(32, 8).toString("base64");
    const swapped = (value: string) =>
      value.slice(0, -4) + (value.endsWith("AAAA") ? "BBBB" : "AAAA");
    for (const [prepare, changes, code] of [
      [() => env.SCHEDULE_DB.exec("DELETE FROM collector_browser_cookies"), {}, "missing"],
      [() => alarmCollection(env, true, leaving([{ ...COOKIES[0]!, expires: 1 }])), {}, "missing"],
      [() => alarmCollection(env, true, leaving(COOKIES)), { COOKIE_KEY: other }, "unreadable"],
      [() => {}, { COOKIE_KEY: "c2hvcnQ=" }, "unreadable"],
      [async () => store(swapped((await sealed())!)), {}, "unreadable"],
      [async () => store(await sealedElsewhere()), {}, "unreadable"],
    ] as const) {
      await prepare();
      const run = leaving(undefined);
      const result = await alarmCollection({ ...env, ...changes }, false, run);
      expect(run.visits).toEqual([]);
      expect(await terminalOf(result)).toMatchObject({
        providerOutcome: "failed",
        safeErrorCode: `cookies-${code}`,
      });
      expect((await alarmCollection({ ...env, ...changes }, true, run)).status).toBe("completed");
      expect(run.visits[0]).not.toHaveProperty("cookies");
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
