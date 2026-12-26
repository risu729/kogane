// INV05: a run whose history walk did not finish never learned its page or
// transaction count, so the `mobile-suica-collection-persisted` line leaves
// both out instead of reporting 0. A finished walk reports what it read,
// including a known 0 for an empty history. The browser bootstrap is a stub
// and the provider is a mocked `fetch`; nothing leaves the test.
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import * as lease from "../../../packages/collection/src/schedule-lease";
import { ASSERTION, vaultBindings } from "../../../packages/collection/test/login-fixture";
import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { emptyPage, historyResponse, syntheticSession, walkPages } from "./history-fixture";
import { TermsAgreementRequiredError } from "../src/login-return";
import type { JreLogin } from "../src/browser-bootstrap";
import type { ScheduledResult } from "../../../packages/collection/src/schedule-result";

let bootstrap: (
  beforeLogin: () => Promise<void>,
  login: JreLogin,
) => Promise<typeof syntheticSession> = async () => syntheticSession;
mock.module("../src/browser-bootstrap", () => ({
  bootstrapMobileSuicaSessionWithBrowser: (
    ...args: [unknown, JreLogin, unknown, unknown, () => Promise<void>]
  ) => bootstrap(args[4], args[1]),
}));
const { alarmCollection } = await import("../src/worker");

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  setSystemTime();
  bootstrap = async () => syntheticSession;
});

const COUNT_FIELDS = ["transactionCount", "pageCount"] as const;

/** The vault's answers for one account with a username and a passkey (ADR 0160). */
const LOGIN = {
  ...vaultBindings(undefined),
  LOGIN: {
    login: async () => ({ status: "ok", logins: [{ username: "fixture-user", fields: {} }] }),
    assertion: async () => ({ status: "ok", assertion: ASSERTION }),
  },
};

/** Run one alarm collection against these history responses and return its persisted line. */
async function run(
  responses: readonly Response[],
  vault: ReturnType<typeof vaultBindings> = LOGIN,
): Promise<{
  line: Record<string, unknown>;
  fetches: number;
  result: ScheduledResult;
  data: FakeR2Bucket;
}> {
  // The fixtures' rows are dated relative to 2026-08-30 JST.
  setSystemTime(new Date("2026-08-30T03:00:00Z"));
  const records: Array<Record<string, unknown>> = [];
  for (const method of ["log", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((value) =>
      records.push(JSON.parse(String(value)) as Record<string, unknown>),
    );
    restores.push(() => spy.mockRestore());
  }
  let fetches = 0;
  const pending = [...responses];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
    fetches += 1;
    const next = pending.shift();
    if (next === undefined) throw new Error("unexpected_request");
    return next;
  }) as unknown as typeof globalThis.fetch);
  restores.push(() => fetchSpy.mockRestore());
  const data = new FakeR2Bucket();
  const env = {
    COLLECTOR_SCHEMA_VERSION: "mobile-suica-worker-poc-v2",
    DATA: data,
    ...vault,
  } as unknown as Env;
  const result = await alarmCollection(env, "", 0);
  const persisted = records.filter(
    (record) => record.event === "mobile-suica-collection-persisted",
  );
  expect(persisted).toHaveLength(1);
  return { line: persisted[0]!, fetches, result, data };
}

describe("Mobile Suica run counts are reported only when the history walk finished", () => {
  test("a finished walk reports its counts", async () => {
    const { line } = await run(walkPages.map(historyResponse));
    expect(line).toMatchObject({ status: "success", transactionCount: 101, pageCount: 2 });
  });

  test("a finished walk over an empty history reports a known zero", async () => {
    const { line } = await run([historyResponse(emptyPage)]);
    expect(line).toMatchObject({ status: "success", transactionCount: 0, pageCount: 1 });
  });

  test("a walk stopped after its first page leaves both counts out", async () => {
    const { line } = await run([
      historyResponse(walkPages[0]!),
      new Response("private-account-body", { status: 503 }),
    ]);
    // The kept page is stored and counted as an artifact, not as the walk's page count.
    expect(line).toMatchObject({ status: "partial", artifactCount: 1, failureCount: 1 });
    for (const field of COUNT_FIELDS) expect(Object.hasOwn(line, field)).toBe(false);
    expect(JSON.stringify(line)).not.toContain("private-account-body");
  });

  test("a walk refused on its first page leaves both counts out", async () => {
    const { line } = await run([new Response("private-account-body", { status: 503 })]);
    expect(line).toMatchObject({ status: "failed", artifactCount: 0, failureCount: 1 });
    for (const field of COUNT_FIELDS) expect(Object.hasOwn(line, field)).toBe(false);
  });

  test("a run whose login the vault refuses opens no browser and leaves both counts out", async () => {
    let opened = false;
    bootstrap = async () => {
      opened = true;
      return syntheticSession;
    };
    const { line, fetches, data } = await run([], vaultBindings({ status: "refused" }));
    expect(opened).toBe(false);
    expect(fetches).toBe(0);
    expect(line).toMatchObject({ status: "failed", artifactCount: 0, failureCount: 1 });
    for (const field of COUNT_FIELDS) expect(Object.hasOwn(line, field)).toBe(false);
    expect(terminalOf(data)).toMatchObject({ safeErrorCode: "login-refused" });
  });
});

/** The terminal a run wrote. */
function terminalOf(data: FakeR2Bucket): Record<string, unknown> {
  const [, stored] = [...data.entries].find(([key]) => key.endsWith("/terminal.json"))!;
  return JSON.parse(new TextDecoder().decode(stored.bytes)) as Record<string, unknown>;
}

const REQUEST = {
  origin: "https://id.jreast.co.jp",
  request: { challenge: "c3ludGhldGlj", rpId: "id.jreast.co.jp", allowCredentials: [] },
};

describe("the login comes from the vault (ADR 0160)", () => {
  test("the browser gets the username and the vault's signature", async () => {
    let got: unknown;
    bootstrap = async (_beforeLogin, { username, sign }) => {
      got = [username, await sign(REQUEST)];
      return syntheticSession;
    };
    await run([historyResponse(emptyPage)]);
    expect(got).toEqual(["fixture-user", ASSERTION]);
  });

  test("a refused signature is stored with the vault's code", async () => {
    bootstrap = async (_beforeLogin, { sign }) => {
      await sign(REQUEST);
      return syntheticSession;
    };
    const { result, data } = await run([], {
      ...LOGIN,
      LOGIN: { ...LOGIN.LOGIN, assertion: async () => ({ status: "none" }) },
    });
    expect(result).toMatchObject({ status: "failed", failureCode: "collection_failed" });
    expect(terminalOf(data)).toMatchObject({ safeErrorCode: "login-none" });
  });

  test("a lease that ends during the login stores nothing", async () => {
    const reason = new lease.CollectionLeaseAbort("collection_deadline_exceeded");
    const held = spyOn(lease, "withCollectionLease").mockImplementation((async (
      _env: unknown,
      _source: unknown,
      work: (signal: AbortSignal) => Promise<unknown>,
    ) => work(AbortSignal.abort(reason))) as never);
    restores.push(() => held.mockRestore());
    const data = new FakeR2Bucket();
    const env = { COLLECTOR_SCHEMA_VERSION: "test", DATA: data, ...LOGIN } as unknown as Env;
    for (const method of ["log", "warn", "error"] as const) {
      const spy = spyOn(console, method).mockImplementation(() => {});
      restores.push(() => spy.mockRestore());
    }
    expect(await alarmCollection(env, "", 0)).toMatchObject({
      status: "failed",
      failureCode: "collection_deadline_exceeded",
    });
    expect(data.entries.size).toBe(0);
  });
});

describe("a login that waits on JRE ID's terms reads as the owner's action", () => {
  test("the terminal and the scheduled result carry manual_agreement_required", async () => {
    bootstrap = async () => {
      throw new TermsAgreementRequiredError();
    };
    const { line, fetches, result, data } = await run([]);
    expect(fetches).toBe(0);
    expect(line).toMatchObject({ status: "failed", artifactCount: 0, failureCount: 1 });
    expect(result).toMatchObject({ status: "failed", failureCode: "manual_agreement_required" });
    expect(result.runIds).toHaveLength(1);
    const terminal = [...data.entries].find(([key]) => key.endsWith("/terminal.json"));
    expect(new TextDecoder().decode(terminal![1].bytes)).toContain("manual_agreement_required");
  });

  test("any other bootstrap failure stays collection_failed", async () => {
    bootstrap = async () => {
      throw new Error("private-text");
    };
    const { result } = await run([]);
    expect(result).toMatchObject({ status: "failed", failureCode: "collection_failed" });
  });
});

// ADR 0140: the bootstrap's login hook records the JRE ID login through the
// core D1 before the passkey login is submitted. This Worker has no
// SCHEDULE_DB here, so the hook's line names what it would have written.
describe("the JRE ID login is recorded", () => {
  test("the bootstrap's login hook records a mobile-suica jre-passkey login", async () => {
    const warned: unknown[] = [];
    const spy = spyOn(console, "warn").mockImplementation((value) => {
      warned.push(JSON.parse(String(value)));
    });
    restores.push(() => spy.mockRestore());
    let hooked = false;
    bootstrap = async (beforeLogin) => {
      await beforeLogin();
      hooked = true;
      return syntheticSession;
    };
    const { line } = await run([historyResponse(emptyPage)]);
    expect(hooked).toBe(true);
    expect(line).toMatchObject({ status: "success" });
    expect(warned).toEqual([
      {
        event: "provider-login-unrecorded",
        source: "mobile-suica",
        channel: "jre-passkey",
        reason: "no_database",
      },
    ]);
  });
});
