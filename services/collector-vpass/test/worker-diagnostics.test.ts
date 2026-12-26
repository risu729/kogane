import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { mysetAnswer } from "../../../packages/parsers/test/fixtures/vpass-credit";
import { afterEach, expect, spyOn, test } from "bun:test";
import { alarmCollection } from "../src/worker";
import * as lease from "../../../packages/collection/src/schedule-lease";
import * as mobileAuth from "../src/mobile-auth";
import { loginBindings, vaultBindings } from "./login-fixture";
const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

test.each(["vpass-shared-collection", "vpass-daily-collection-complete", "all"])(
  "a throwing %s sink preserves a successful alarm and does not repeat requests or writes",
  async (sink) => {
    const records: Record<string, unknown>[] = [];
    let thrownLogs = 0;
    for (const method of ["log", "error"] as const) {
      const spy = spyOn(console, method).mockImplementation((value) => {
        const record = JSON.parse(String(value)) as { event: string };
        records.push(record);
        if (sink === "all" || record.event === sink) {
          thrownLogs++;
          throw new Error("private-logger-failure");
        }
      });
      restores.push(() => spy.mockRestore());
    }
    // Synthetic auth boundary: no real key, credential, session or provider request.
    const authSpies = [
      spyOn(mobileAuth, "assertPublicKeyHash").mockImplementation(() => {}),
      spyOn(mobileAuth, "buildConfigAuth").mockReturnValue("synthetic-config-auth"),
      spyOn(mobileAuth, "buildFirstLoginAuth").mockReturnValue("synthetic-login-auth"),
    ];
    restores.push(() => authSpies.forEach((spy) => spy.mockRestore()));
    const member = (content: Record<string, unknown>) =>
      Response.json({ header: { resultCode: 0 }, body: { content } });
    const responses = [
      Response.json(
        { status: 200 },
        {
          headers: {
            "x-vappsessiontime": "synthetic-time",
            "set-cookie": "sid=synthetic-cookie; Path=/",
          },
        },
      ),
      Response.json({ status: 200, data: { login_token: "synthetic-token" } }),
      member({
        DropdownListInitDisplayServiceBean: {
          multiCardInfoList: [{ name: "Synthetic card", value: "synthetic-card" }],
        },
      }),
      member({ MultiCardUpdateBean: { cardIdentifyKey: "synthetic-card" } }),
      member({ WebMeisaiTopDisplayServiceBean: { seikyuYMList: [{ value: "209901" }] } }),
      member({}),
      member({}),
      member({}),
      member({}),
      member({}),
      member(mysetAnswer(null).body.content),
      member({
        WebMeisaiTopDisplayServiceBean: {
          meisaiList: [],
          webMeisaiTopK3Vo: { allCnt: "0", nextPageRow: "1" },
        },
      }),
    ];
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          const response = responses.shift();
          if (!response) throw new Error("unexpected synthetic request");
          return response;
        },
        { preconnect: () => {} },
      ),
    );
    restores.push(() => fetcher.mockRestore());
    const data = new FakeR2Bucket();
    const env = {
      DATA: data,
      VPASS_AUTH_PUBLIC_KEY_B64: "c3ludGhldGlj",
      VPASS_CONFIG_PUBLIC_KEY_B64: "c3ludGhldGlj",
      VPASS_DEVICE_ID: "00000000-0000-4000-8000-000000000000",
      ...loginBindings(),
    } as unknown as Parameters<typeof alarmCollection>[0];
    const result = await alarmCollection(env, "0 21 * * *", Date.parse("2026-09-05T00:00:00Z"));
    expect(result, JSON.stringify({ requests: fetcher.mock.calls.length, records })).toEqual({
      status: "completed",
      runIds: ["2026-09-05T00-00-00-000Z-credit-card-001", "2026-09-05T00-00-00-000Z-card-001"],
      failureCode: null,
    });
    expect(fetcher).toHaveBeenCalledTimes(12);
    expect(thrownLogs).toBeGreaterThan(0);
    expect(responses).toHaveLength(0);
    expect(data.putKeys).toHaveLength(data.entries.size);
    const terminals = [...data.entries].filter(([key]) => key.endsWith("/terminal.json"));
    expect(terminals).toHaveLength(2);
    expect(JSON.parse(new TextDecoder().decode(terminals[0]![1].bytes)).providerOutcome).toBe(
      "success",
    );
  },
);

test("scheduled login failure produces a correlated terminal record and safe R2 error", async () => {
  const records: Array<Record<string, unknown>> = [];
  for (const method of ["log", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((value) =>
      records.push(JSON.parse(String(value))),
    );
    restores.push(() => spy.mockRestore());
  }
  const data = new FakeR2Bucket();
  const env = {
    DATA: data,
    ...loginBindings(),
  } as unknown as Parameters<typeof alarmCollection>[0];
  expect(
    (await alarmCollection(env, "0 21 * * *", Date.parse("2026-09-05T00:00:00Z"))).status,
  ).toBe("failed");
  expect(records).toContainEqual(
    expect.objectContaining({
      source: "vpass",
      stage: "session-open",
      outcome: "failed",
      category: "configuration",
    }),
  );
  expect(records).toContainEqual(
    expect.objectContaining({
      stage: "terminal",
      outcome: "failed",
      runId: "2026-09-05T00-00-00-000Z",
    }),
  );
  const terminal = [...data.entries].find(([key]) => key.endsWith("/terminal.json"));
  expect(terminal).toBeDefined();
  expect(JSON.parse(new TextDecoder().decode(terminal![1].bytes)).providerOutcome).toBe("failed");
});

test("a login that cannot be read ends the run with its code before Vpass is asked", async () => {
  const records: Array<Record<string, unknown>> = [];
  for (const method of ["log", "warn", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((value) => {
      records.push(JSON.parse(String(value)) as Record<string, unknown>);
    });
    restores.push(() => spy.mockRestore());
  }
  const fetcher = spyOn(globalThis, "fetch");
  restores.push(() => fetcher.mockRestore());
  const data = new FakeR2Bucket();
  const env = {
    DATA: data,
    ...vaultBindings({ status: "none" }),
  } as unknown as Parameters<typeof alarmCollection>[0];
  const result = await alarmCollection(env, "0 21 * * *", Date.parse("2026-09-05T00:00:00Z"));
  expect(result).toMatchObject({ status: "failed", runIds: ["2026-09-05T00-00-00-000Z-run"] });
  expect(fetcher).not.toHaveBeenCalled();
  expect(records).toContainEqual({
    event: "vpass-login-read-failed",
    runId: "2026-09-05T00-00-00-000Z",
    errorCode: "login-none",
  });
  const terminal = [...data.entries].find(([key]) => key.endsWith("/terminal.json"));
  expect(JSON.parse(new TextDecoder().decode(terminal![1].bytes))).toMatchObject({
    providerOutcome: "failed",
    safeErrorCode: "login-none",
    units: [{ unitKey: "run", safeErrorCode: "login-none" }],
  });
});

test("a lease that ends during the login read contacts Vpass and stores a run no more", async () => {
  for (const method of ["log", "warn", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation(() => {});
    restores.push(() => spy.mockRestore());
  }
  const lost = new AbortController();
  const leased = spyOn(lease, "withCollectionLease").mockImplementation(((
    _env: unknown,
    _source: string,
    run: (signal: AbortSignal) => unknown,
  ) => run(lost.signal)) as typeof lease.withCollectionLease);
  restores.push(() => leased.mockRestore());
  const fetcher = spyOn(globalThis, "fetch");
  restores.push(() => fetcher.mockRestore());
  const data = new FakeR2Bucket();
  const env = {
    DATA: data,
    ...loginBindings(),
    IDENTITY: {
      getToken: async () => {
        lost.abort(new lease.CollectionLeaseAbort("collection_lease_lost"));
        return "synthetic-token";
      },
    },
  } as unknown as Parameters<typeof alarmCollection>[0];
  expect(await alarmCollection(env, "0 21 * * *", Date.parse("2026-09-05T00:00:00Z"))).toEqual({
    status: "failed",
    runIds: [],
    failureCode: "collection_lease_lost",
  });
  expect(fetcher).not.toHaveBeenCalled();
  expect(data.putKeys).toEqual([]);
});

test("each Vpass request is traced under its stage and operation without credentials or cookies", async () => {
  const lines: Array<Record<string, unknown>> = [];
  for (const method of ["log", "warn", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((value) => {
      lines.push(JSON.parse(String(value)) as Record<string, unknown>);
    });
    restores.push(() => spy.mockRestore());
  }
  const authSpies = [
    spyOn(mobileAuth, "assertPublicKeyHash").mockImplementation(() => {}),
    spyOn(mobileAuth, "buildConfigAuth").mockReturnValue("synthetic-config-auth"),
    spyOn(mobileAuth, "buildFirstLoginAuth").mockReturnValue("synthetic-login-auth"),
  ];
  restores.push(() => authSpies.forEach((spy) => spy.mockRestore()));
  const secrets = {
    deviceId: "00000000-0000-4000-8000-00000000abcd",
    id: "SyntheticVpassId",
    password: "SyntheticVpassPw",
    cookie: "SyntheticCookieValue",
  };
  let calls = 0;
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        calls += 1;
        if (calls === 1)
          return Response.json(
            { status: 200 },
            {
              headers: {
                "x-vappsessiontime": "SyntheticSessionTime",
                "set-cookie": `sid=${secrets.cookie}; Path=/`,
              },
            },
          );
        // A transport error quoting every held value must lose them all.
        throw new Error(
          `refused ${secrets.id} ${secrets.password} ${secrets.deviceId} ${secrets.cookie} SyntheticSessionTime`,
        );
      },
      { preconnect: () => {} },
    ),
  );
  restores.push(() => fetcher.mockRestore());
  const env = {
    DATA: new FakeR2Bucket(),
    VPASS_AUTH_PUBLIC_KEY_B64: "c3ludGhldGlj",
    VPASS_CONFIG_PUBLIC_KEY_B64: "c3ludGhldGlj",
    VPASS_DEVICE_ID: secrets.deviceId,
    ...loginBindings(secrets.id, secrets.password),
  } as unknown as Parameters<typeof alarmCollection>[0];
  const result = await alarmCollection(env, "0 21 * * *", Date.parse("2026-09-05T00:00:00Z"));
  expect(result.status).not.toBe("completed");
  // The third spy stands in for `buildFirstLoginAuth`.
  expect(authSpies[2]!.mock.calls[0]![0]).toMatchObject({
    loginId: secrets.id,
    password: secrets.password,
  });
  const trace = lines.filter((line) => line.event === "collector-trace");
  expect(trace).toContainEqual(
    expect.objectContaining({
      source: "vpass",
      stage: "session-open",
      op: "login",
      kind: "http",
      method: "POST",
      host: "spap.smbc-card.com",
      path: "/api/v3/common/Config",
      status: 200,
    }),
  );
  expect(trace).toContainEqual(
    expect.objectContaining({
      op: "login",
      kind: "http",
      path: "/api/v3/Fauth",
      message: "refused <secret> <secret> <secret> <secret> <secret>",
    }),
  );
  const text = JSON.stringify(trace);
  for (const value of Object.values(secrets)) expect(text).not.toContain(value);
});

test("the login token and card keys Vpass returns are registered before the next request", async () => {
  const lines: Array<Record<string, unknown>> = [];
  for (const method of ["log", "warn", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((value) => {
      lines.push(JSON.parse(String(value)) as Record<string, unknown>);
    });
    restores.push(() => spy.mockRestore());
  }
  const authSpies = [
    spyOn(mobileAuth, "assertPublicKeyHash").mockImplementation(() => {}),
    spyOn(mobileAuth, "buildConfigAuth").mockReturnValue("synthetic-config-auth"),
    spyOn(mobileAuth, "buildFirstLoginAuth").mockReturnValue("synthetic-login-auth"),
  ];
  restores.push(() => authSpies.forEach((spy) => spy.mockRestore()));
  const token = "SyntheticLoginToken";
  const cardKey = "SyntheticCardKey";
  const responses: Array<() => Response> = [
    () =>
      Response.json(
        { status: 200 },
        { headers: { "x-vappsessiontime": "time", "set-cookie": "sid=cookie-value; Path=/" } },
      ),
    () => Response.json({ status: 200, data: { login_token: token } }),
    () =>
      Response.json({
        header: { resultCode: 0 },
        body: {
          content: {
            DropdownListInitDisplayServiceBean: {
              multiCardInfoList: [{ name: "Synthetic card", value: cardKey }],
            },
          },
        },
      }),
  ];
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        const next = responses.shift();
        if (next) return next();
        throw new Error(`refused ${token} ${cardKey}`);
      },
      { preconnect: () => {} },
    ),
  );
  restores.push(() => fetcher.mockRestore());
  const env = {
    DATA: new FakeR2Bucket(),
    VPASS_AUTH_PUBLIC_KEY_B64: "c3ludGhldGlj",
    VPASS_CONFIG_PUBLIC_KEY_B64: "c3ludGhldGlj",
    VPASS_DEVICE_ID: "00000000-0000-4000-8000-000000000000",
    ...loginBindings(),
  } as unknown as Parameters<typeof alarmCollection>[0];
  await alarmCollection(env, "0 21 * * *", Date.parse("2026-09-05T00:00:00Z"));
  const trace = lines.filter((line) => line.event === "collector-trace");
  expect(trace).toContainEqual(
    expect.objectContaining({
      stage: "card-collection",
      op: "card",
      kind: "http",
      message: "refused <secret> <secret>",
    }),
  );
  const text = JSON.stringify(trace);
  for (const value of [token, cardKey]) expect(text).not.toContain(value);
});
