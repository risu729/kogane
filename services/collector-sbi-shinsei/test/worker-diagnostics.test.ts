import { emptyReportHandoff, inventoryDatabase } from "./monthly-report-fixtures";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { loginBindings, vaultBindings } from "../../../packages/collection/test/login-fixture";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  CONTAINER_RUN_HEADER,
  type ContainerRun,
} from "../../../packages/collection/src/container-run";
import {
  FakeContainer,
  fakeContainerState,
  leaseLostBy,
} from "../../../packages/collection/test/fake-container";
import { savingsRetention } from "../src/savings-activity";

let handoff = "";
let fetchCalls = 0;
let destroyFails = false;
let standAsideFails = false;
let bucket = new FakeR2Bucket();
let startFails = false;
let stubs = 0;
let collectBody: { credentialJson: string; relayUrl: string; relayToken?: string } = {
  credentialJson: "",
  relayUrl: "",
};
let fetchFails = false;
let destroyCalls = 0;
let responseStatus = 200;
let containerCalls: unknown[] = [];
let dropRequest: (error: Error) => void = () => undefined;
let lease: ReturnType<typeof leaseLostBy> | undefined;
mock.module("@cloudflare/containers", () => ({
  Container: FakeContainer,
  // The container that collected before only stands aside.
  getContainer: (_: unknown, name: string) => ({
    standAside: async (run: ContainerRun) => {
      containerCalls.push([name, "stand-aside", run]);
      if (standAsideFails) throw new Error("Bearer synthetic-secret");
    },
  }),
}));
const managed = (name: string, options: unknown) => ({
  beginRun: async (run: ContainerRun) => {
    containerCalls.push([name, "begin", run, options]);
    if (startFails) throw new Error("container_not_ready");
  },
  fetch: async (request: Request) => {
    fetchCalls++;
    containerCalls.push([name, "fetch", request.headers.get(CONTAINER_RUN_HEADER)]);
    if (lease) {
      const answer = new Promise<Response>((_resolve, reject) => {
        dropRequest = reject;
      });
      lease.beat();
      return answer;
    }
    collectBody = (await request.json()) as typeof collectBody;
    if (fetchFails) throw new Error("Bearer synthetic-secret");
    return new Response(handoff, { status: responseStatus });
  },
  endRun: async (runId: string) => {
    destroyCalls++;
    containerCalls.push([name, "end", runId]);
    dropRequest(new Error("synthetic connection loss"));
    if (destroyFails) throw new Error("Bearer synthetic-secret");
    return { destroyed: true };
  },
});
const { COLLECTION_HOSTS, runCollection, SbiShinseiCollectorContainer } =
  await import("../src/worker");
afterEach(() => {
  containerCalls = [];
  lease?.spy.mockRestore();
  lease = undefined;
  destroyFails = false;
  standAsideFails = false;
  startFails = false;
  stubs = 0;
  fetchCalls = 0;
  fetchFails = false;
  destroyCalls = 0;
  responseStatus = 200;
});

async function trigger(loggingFails = false, inventoryFails = false, bindings: object = {}) {
  const logs: Record<string, unknown>[] = [];
  const capture = (value: string) => {
    if (loggingFails) throw new Error("logger unavailable");
    logs.push(JSON.parse(value));
  };
  const spies = [
    spyOn(console, "error").mockImplementation(capture),
    spyOn(console, "warn").mockImplementation(capture),
    spyOn(console, "log").mockImplementation(capture),
  ];
  const data = (bucket = new FakeR2Bucket());
  try {
    handoff = emptyReportHandoff(handoff);
    const response = await runCollection({
      SCHEDULE_DB: lease
        ? lease.database
        : inventoryFails
          ? {
              prepare: () => ({
                ...inventoryDatabase.prepare(),
                all: async () => {
                  throw new Error("private-database-message");
                },
              }),
            }
          : inventoryDatabase,
      ...loginBindings({ username: "0120345678", password: "synthetic-secret" }),
      ...bindings,
      RELAY_TOKEN: "synthetic-relay",
      RELAY_PUBLIC_URL: "wss://worker.invalid/tcp",
      COLLECTOR_SCHEMA_VERSION: "sbi-shinsei-worker-poc-v1",
      COLLECTOR_CONTAINER: {},
      COLLECTOR: {
        getByName: (name: string, options: unknown) => {
          stubs++;
          return managed(name, options);
        },
      },
      DATA: data,
    } as unknown as Env);
    const result = response as {
      runId: string;
      status: string;
      manifestKey: string;
    };
    const stored = [...data.entries]
      .filter(([key]) => !key.startsWith("runs/"))
      .map(([key, entry]) => ({ key, body: entry.bytes }));
    stored.sort(
      (a, b) => Number(a.key === result.manifestKey) - Number(b.key === result.manifestKey),
    );
    return {
      response,
      result,
      logs,
      stored,
      data,
    };
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
}

describe("Shinsei Worker failure logging", () => {
  test("a failed history scope stays in memory and does not enter logs, manifests or the scheduled result", async () => {
    const fixtures = await Bun.file(`${import.meta.dir}/fixtures/core-responses.json`).json();
    const account = {
      accountNo: "000000000000001",
      currency: "JPY",
      productCode: "601",
      balance: "1000",
      yenEqui: "1000",
    };
    fixtures.topBalances.responseParam.overview.responseParam.savingsDetails = [account];
    handoff = JSON.stringify({
      ok: true,
      responses: Object.fromEntries(
        ["topBalances", "balanceSummary", "exchangeRate", "yenDeposit"].map((key) => [
          key,
          JSON.stringify(fixtures[key]),
        ]),
      ),
      history: {
        ...savingsRetention(new Date()),
        accounts: [
          {
            accountNo: account.accountNo,
            currency: account.currency,
            productCode: account.productCode,
            errorCode: "history_read_failed",
          },
        ],
      },
    });
    const { response, logs, stored } = await trigger();
    expect(response.status).toBe("partial");
    const manifest = JSON.parse(new TextDecoder().decode(stored.at(-1)!.body));
    for (const value of [response, logs, manifest]) {
      expect(JSON.stringify(value)).not.toContain("historyScope");
      expect(JSON.stringify(value)).not.toContain(account.accountNo);
    }
    expect(response.failures).toMatchObject([
      {
        operation: "read:history-0001",
        errorType: "ProviderReadError",
        message: "provider_read_failed",
      },
    ]);
  });
  test("unavailable document inventory stops before a provider request and logs no private error", async () => {
    const { result, logs } = await trigger(false, true);
    expect(result.status).toBe("failed");
    expect(fetchCalls).toBe(0);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-collection-failure",
        diagnostics: expect.objectContaining({ stage: "report-inventory" }),
      }),
    );
    expect(JSON.stringify(logs)).not.toContain("private-database-message");
  });
  test("logs the failed stage before teardown and correlates its relay without exposing credentials", async () => {
    handoff = JSON.stringify({
      ok: false,
      stage: "security-connect-timeout",
      authenticationAttempted: true,
    });
    const { response, result, logs, stored } = await trigger();
    expect(response.status).toBe("failed");
    const failed = logs.findIndex((entry) => entry.event === "sbi-shinsei-collection-failure");
    const teardown = logs.findIndex(
      (entry) => entry.event === "sbi-shinsei-container-teardown-start",
    );
    expect(failed).toBeGreaterThanOrEqual(0);
    expect(failed).toBeLessThan(teardown);
    expect(logs[failed]).toMatchObject({
      runId: result.runId,
      phase: "collection",
      diagnostics: { stage: "security-connect-timeout", authenticationAttempted: true },
    });
    // The internal relay: nothing outside the container reaches it, so no token.
    expect(collectBody.relayUrl).toBe(`ws://relay.internal/tcp?runId=${result.runId}`);
    expect(collectBody).not.toHaveProperty("relayToken");
    expect(JSON.stringify(logs)).not.toContain("synthetic-secret");
    const manifest = JSON.parse(new TextDecoder().decode(stored.at(-1)!.body));
    expect(manifest.failures[0].message).toBe("collector_request_failed");
    expect(manifest.failures[0].diagnostics).toBeUndefined();
  });

  test("a container transport error is attributed to container-request", async () => {
    fetchFails = true;
    const { logs } = await trigger();
    expect(logs.find((entry) => entry.event === "sbi-shinsei-collection-failure")).toMatchObject({
      diagnostics: { stage: "container-request" },
    });
    expect(JSON.stringify(logs)).not.toContain("synthetic-secret");
  });

  test("a rejected container HTTP response is not logged as a successful request", async () => {
    responseStatus = 503;
    const { response, logs } = await trigger();
    expect(response.status).toBe("failed");
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-stage",
        stage: "container-request",
        outcome: "failed",
      }),
    );
    expect(logs).not.toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-stage",
        stage: "container-request",
        outcome: "success",
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-collection-failure",
        diagnostics: { stage: "container-request", httpStatus: 503 },
      }),
    );
  });

  test("SDK HTTP500 reason survives in the strict source manifest without leaking body text", async () => {
    responseStatus = 500;
    handoff = "Failed to start container: synthetic-secret";
    const { response, logs, stored } = await trigger();
    expect(response.status).toBe("failed");
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-container-response-failure",
        httpStatus: 500,
        reason: "startup-failed",
      }),
    );
    const manifest = JSON.parse(new TextDecoder().decode(stored.at(-1)!.body));
    expect(Object.keys(manifest.failures[0]).sort()).toEqual(["errorType", "message", "operation"]);
    expect(manifest.failures[0].errorType).toBe("ContainerResponseError");
    expect(manifest.failures[0].message).toBe("collector_request_failed");
    expect(JSON.stringify(logs)).not.toContain("synthetic-secret");
    expect(JSON.stringify(manifest)).not.toContain("synthetic-secret");
  });

  test("a validated prefix with a failed later read logs partial collection and terminal outcomes", async () => {
    const fixtures = await Bun.file(`${import.meta.dir}/fixtures/core-responses.json`).json();
    handoff = JSON.stringify({
      ok: true,
      responses: {
        topBalances: JSON.stringify(fixtures.topBalances),
        balanceSummary: JSON.stringify(fixtures.balanceSummary),
      },
      failure: { dataset: "exchange-rate", stage: "exchange-rate-http-503" },
    });
    const { response, result, logs } = await trigger();
    expect(response.status).not.toBe("failed");
    expect(result.status).toBe("partial");
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-stage",
        stage: "collection",
        outcome: "partial",
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-stage",
        stage: "terminal",
        outcome: "partial",
      }),
    );
    expect(logs).not.toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-stage",
        stage: "collection",
        outcome: "success",
      }),
    );
  });

  test("teardown errors stay separate and do not turn a successful collection into a failure", async () => {
    const fixtures = await Bun.file(`${import.meta.dir}/fixtures/core-responses.json`).json();
    handoff = JSON.stringify({
      ok: true,
      responses: {
        topBalances: JSON.stringify(fixtures.topBalances),
        balanceSummary: JSON.stringify(fixtures.balanceSummary),
        exchangeRate: JSON.stringify(fixtures.exchangeRate),
        yenDeposit: JSON.stringify(fixtures.yenDeposit),
      },
    });
    destroyFails = true;
    const { response, result, logs } = await trigger();
    expect(response.status).not.toBe("failed");
    expect(result.status).toBe("success");
    expect(logs.some((entry) => entry.event === "sbi-shinsei-collection-failure")).toBe(false);
    expect(
      logs.find((entry) => entry.event === "sbi-shinsei-container-destroy-failed"),
    ).toMatchObject({ runId: result.runId, phase: "teardown" });
    expect(JSON.stringify(logs)).not.toContain("synthetic-secret");
  });
});

describe("Shinsei logging remains best effort", () => {
  test("logger errors preserve the collection failure, manifest and teardown", async () => {
    handoff = JSON.stringify({
      ok: false,
      stage: "security-connect-timeout",
      authenticationAttempted: true,
    });
    const { response, result, stored } = await trigger(true);
    expect(response.status).toBe("failed");
    expect(result.status).toBe("failed");
    expect(destroyCalls).toBe(1);
    const manifest = JSON.parse(new TextDecoder().decode(stored.at(-1)!.body));
    expect(manifest.failures[0].message).toBe("collector_request_failed");
    expect(manifest.failures[0].message).not.toContain("logger");
  });

  test("logger and teardown errors preserve successful collection and storage", async () => {
    const fixtures = await Bun.file(`${import.meta.dir}/fixtures/core-responses.json`).json();
    handoff = JSON.stringify({
      ok: true,
      responses: {
        topBalances: JSON.stringify(fixtures.topBalances),
        balanceSummary: JSON.stringify(fixtures.balanceSummary),
        exchangeRate: JSON.stringify(fixtures.exchangeRate),
        yenDeposit: JSON.stringify(fixtures.yenDeposit),
      },
    });
    destroyFails = true;
    const { response, result, stored } = await trigger(true);
    expect(response.status).not.toBe("failed");
    expect(result.status).toBe("success");
    expect(destroyCalls).toBe(1);
    expect(stored).toHaveLength(6);
  });
});

describe("the login comes from Recludat (ADR 0160)", () => {
  test("the container gets the branch, the account number and the password of the saved login", async () => {
    responseStatus = 503;
    const { logs } = await trigger();
    expect(JSON.parse(collectBody.credentialJson)).toEqual({
      branchNumber: "012",
      accountNumber: "0345678",
      powerDirectPassword: "synthetic-secret",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({ op: "recludat-login", outcome: "success" }),
    );
    for (const secret of ["0120345678", "0345678", "synthetic-secret", "synthetic-token"])
      expect(JSON.stringify(logs)).not.toContain(secret);
  });

  const login = { username: "0120345678", password: "synthetic-secret", fields: {} };
  test.each<[string, unknown, string]>([
    ["no saved login", { status: "none" }, "login-none"],
    ["a refused Worker", { status: "refused" }, "login-refused"],
    ["two logins", { status: "ok", logins: [login, login] }, "login-several"],
  ])("%s ends the run before a container starts", async (_name, answer, expected) => {
    const { result, logs, data } = await trigger(false, false, vaultBindings(answer));
    expect(result.status).toBe("failed");
    expect(containerCalls.map((call) => (call as unknown[])[1])).toEqual(["end"]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-collection-failure",
        operation: "login-read",
        errorType: "LoginReadFailure",
        message: expected,
      }),
    );
    const [, terminal] = [...data.entries].find(([key]) => key.startsWith("runs/"))!;
    expect(JSON.parse(new TextDecoder().decode(terminal.bytes)).safeErrorCode).toBe(expected);
  });

  test("a lease that ends during the read stores nothing", async () => {
    lease = leaseLostBy();
    const lost = lease;
    const vault = {
      login: async () => {
        lost.beat();
        return new Promise(() => undefined);
      },
    };
    await expect(trigger(false, false, { LOGIN: vault })).rejects.toThrow("collection_lease_lost");
    expect(fetchCalls).toBe(0);
    expect(bucket.entries.size).toBe(0);
  });
});

describe("the container belongs to the run that holds the lease", () => {
  test("every run uses one container under its own id", async () => {
    responseStatus = 503;
    const before = Date.now();
    const { result } = await trigger();
    const { startedAt } = (containerCalls[1] as [string, string, ContainerRun])[2];
    expect(Date.parse(startedAt)).toBeGreaterThanOrEqual(before);
    const name = "sbi-shinsei";
    expect(containerCalls).toEqual([
      // Never a browser in both containers: the earlier one is stopped first.
      ["sbi-shinsei-collection", "stand-aside", { runId: result.runId, startedAt }],
      [name, "begin", { runId: result.runId, startedAt }, { locationHint: "apac-ne" }],
      [name, "fetch", result.runId],
      [name, "end", result.runId],
    ]);
  });

  test("an earlier container that cannot be stopped fails the run before any login", async () => {
    standAsideFails = true;
    const { result, logs } = await trigger();
    expect(result.status).toBe("failed");
    expect(containerCalls.map((call) => (call as unknown[])[1])).toEqual(["stand-aside", "end"]);
    expect(JSON.stringify(logs)).toContain("sbi-shinsei-container-stand-aside-failed");
    expect(JSON.stringify(logs)).not.toContain("synthetic-secret");
  });

  test("a container that does not start fails the run before any login, and says why", async () => {
    startFails = true;
    const { result, logs } = await trigger();
    expect(result.status).toBe("failed");
    expect(containerCalls.map((call) => (call as unknown[])[1])).toEqual([
      "stand-aside",
      "begin",
      "end",
    ]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sbi-shinsei-stage",
        stage: "container-start",
        outcome: "failed",
        code: "container_not_ready",
      }),
    );
  });

  test("the end takes a stub of its own", async () => {
    responseStatus = 503;
    await trigger();
    expect(stubs).toBe(2);
  });

  test("the relay and the container's own proxy admit the same hosts", async () => {
    const server = await Bun.file(`${import.meta.dir}/../container/server.mjs`).text();
    const list = /const PROXY_HOSTS = new Set\(\[([^\]]*)\]\)/u.exec(server)![1]!;
    const hosts = [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1]!);
    expect(hosts.sort()).toEqual([...COLLECTION_HOSTS].sort());
  });

  test("a run that loses its lease ends its container while the request still waits", async () => {
    lease = leaseLostBy();
    await expect(trigger()).rejects.toThrow("collection_lease_lost");
    expect(fetchCalls).toBe(1);
    expect(destroyCalls).toBeGreaterThan(0);
  });

  test("the object refuses a run that another one replaced and keeps its container", async () => {
    const spies = (["log", "warn"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => undefined),
    );
    try {
      const state = fakeContainerState();
      const object = new SbiShinseiCollectorContainer(state as never, {} as never);
      const request = (runId: string) =>
        object.fetch(
          new Request("http://container/collect", { headers: { [CONTAINER_RUN_HEADER]: runId } }),
        );
      await object.beginRun({ runId: "a", startedAt: "2026-01-01T00:00:01.000Z" });
      expect((await request("a")).status).toBe(200);
      await object.beginRun({ runId: "b", startedAt: "2026-01-01T00:00:02.000Z" });
      expect((await request("a")).status).toBe(409);
      expect(await object.endRun("a")).toEqual({ destroyed: false });
      expect((await request("b")).status).toBe(200);
      expect(await object.endRun("b")).toEqual({ destroyed: true });
      expect(state.container.running).toBe(false);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
