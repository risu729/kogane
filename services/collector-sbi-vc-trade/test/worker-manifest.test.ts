// The collector manifest a shared-mode run stores in DATA names the objects
// DATA holds. The Durable Object runs end to end in Bun with the gateway
// answered by a synthetic fake; no provider is contacted and no real account
// value appears anywhere.
import { afterEach, describe, expect, mock, spyOn, test, setSystemTime } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { objectKey, readTerminal, usageCheckAnswers } from "../../../packages/collection/src/index";
import { encryptSession } from "../src/crypto";
import type { SessionMaterial } from "../src/types";
import type { ReadRange } from "../../../packages/collection/src/read-range";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: DurableObjectState;
    env: Env;
    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
const { SbiVcSessionState } = await import("../src/worker");

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const SEED: SessionMaterial = {
  cookies: {
    vctBffSid: "synthetic-sid",
    jSessionId: "synthetic-jsession",
    awsAlbApp: ["app0", "app1", "app2", "app3"],
    awsAlb: "synthetic-alb",
    awsAlbCors: "synthetic-cors",
  },
  secureKey: "synthetic-secure",
};

/** One synthetic gateway answer per read; every paged list is one page long. */
function gateway(_input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = JSON.parse(String(init?.body)) as {
    event: string;
    data: Record<string, unknown>;
  };
  if (request.event === "executionList" && request.data.isExOrder === "false")
    return Promise.resolve(
      Response.json({
        meta: { status: "OK" },
        body: { list: [], pageNumber: 0, pageSize: 20, totalSize: 0, totalNumOfPages: 0 },
      }),
    );
  if (request.event === "lendingStatusList")
    return Promise.resolve(
      Response.json({
        meta: { status: "OK" },
        body: { list: [], pageNumber: 0, pageSize: 15, totalSize: 0, totalNumOfPages: 0 },
      }),
    );
  const paged = request.event === "executionList" || request.event === "getCashflowList";
  if (request.event === "tradeReportList")
    return Promise.resolve(
      Response.json({
        meta: { status: "OK" },
        body:
          request.data.statementType === "MONTH" || request.data.statementType === "YEAR"
            ? { list: [], pageNumber: "0", totalSize: "0", totalNumOfPages: "0" }
            : { list: [] },
      }),
    );
  return Promise.resolve(
    Response.json({
      meta: { status: "OK", secureKey: "synthetic-next-secure", timestamp: "synthetic" },
      body: paged
        ? {
            list: [{ synthetic: request.event, cashflowID: "synthetic-flow" }],
            pageNumber: Number(request.data.pageNumber),
            pageSize: Number(request.data.pageSize),
            totalNumOfPages: 1,
            totalSize: 1,
          }
        : { synthetic: request.event },
    }),
  );
}

const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

async function collect(response: typeof gateway = gateway, range?: ReadRange) {
  const values = new Map<string, unknown>([["session", await encryptSession(SEED, KEY)]]);
  const state = {
    storage: {
      get: async (name: string) => values.get(name),
      put: async (name: string | Record<string, unknown>, value?: unknown) => {
        if (typeof name === "string") values.set(name, value);
        else for (const [field, item] of Object.entries(name)) values.set(field, item);
      },
      delete: async (name: string) => values.delete(name),
    },
    abort: () => undefined,
  } as unknown as DurableObjectState;
  const data = new FakeR2Bucket();
  // The site is asked only through the tunnel, never by the Worker's own egress.
  for (const spy of [
    spyOn(globalThis, "fetch").mockRejectedValue(new Error("network_forbidden_in_fixture")),
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ])
    restores.push(() => spy.mockRestore());
  const session = new SbiVcSessionState(state, {
    SESSION_ENCRYPTION_KEY: KEY,
    COLLECTOR_SCHEMA_VERSION: "sbi-vc-trade-worker-poc-v1",
    DATA: data,
    TAMIA: { fetch: response },
  } as unknown as Env);
  const summary = await session.runCollection(range);
  return { summary, data };
}

describe("the stored collector manifest", () => {
  test("names the content-addressed object of every artifact, as the terminal does", async () => {
    const { summary, data } = await collect();
    expect(summary.status).toBe("partial");
    const read = await readTerminal(data, "sbi-vc-trade", summary.runId);
    if (read.outcome !== "found") throw new Error("terminal missing");
    expect(read.manifest.units.find((unit) => unit.unitKey === "account")?.coverageStatus).toBe(
      "complete",
    );
    const leverage = read.manifest.units.filter((unit) =>
      unit.unitKey.startsWith("executions-leverage-"),
    );
    expect(leverage).toHaveLength(4);
    expect(
      leverage.every(
        (unit) =>
          unit.coverageStatus === "partial" &&
          unit.artifactCount === 1 &&
          unit.safeErrorCode === "leverage_execution_transport_unverified",
      ),
    ).toBe(true);
    expect(
      Object.fromEntries(
        usageCheckAnswers(read.manifest).map((entry) => [entry.check, entry.result]),
      ),
    ).toEqual({
      lending: "unused",
      // The synthetic summary is not empty, and the synthetic flows name no type.
      "leverage-execution": "in_use",
      "other-cash-flow": "unreadable",
      "staking-reward": "unreadable",
      wrap: "unused",
    });
    const manifestRef = read.manifest.artifacts.find(
      (entry) => entry.artifactKey === "manifest.json",
    )!.storageRef.key;
    const manifest = JSON.parse(new TextDecoder().decode(data.entries.get(manifestRef)!.bytes)) as {
      artifacts: { dataset: string; key: string; sha256: string; bytes: number }[];
    };
    const planned = read.manifest.artifacts.filter(
      (entry) => entry.artifactKey !== "manifest.json",
    );
    const year = Number(
      new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: "Asia/Tokyo" }).format(
        new Date(),
      ),
    );
    expect(manifest.artifacts).toHaveLength(13 + 2 * (year - 2018 + 1));
    expect(manifest.artifacts).toHaveLength(planned.length);
    for (const entry of manifest.artifacts) {
      const terminalEntry = planned.find(
        (candidate) => candidate.artifactKey === `${entry.dataset}.json`,
      );
      // Digest, size and key are those of the object DATA holds. Before the
      // key was content-addressed it named a run-prefix staging key that
      // shared mode never writes.
      expect(terminalEntry?.sha256).toBe(entry.sha256);
      expect(terminalEntry?.byteSize).toBe(entry.bytes);
      expect(entry.key).toBe(objectKey(entry.sha256));
      expect(terminalEntry?.storageRef.key).toBe(entry.key);
      expect(data.entries.get(entry.key)?.bytes.byteLength).toBe(entry.bytes);
    }
  });
});

test("a prior rejected gateway suppresses all leverage requests without harming the account", async () => {
  let leverageRequests = 0;
  let lendingRequests = 0;
  const { summary, data } = await collect(async (input, init) => {
    const request = JSON.parse(String(init?.body)) as {
      event: string;
      data: Record<string, unknown>;
    };
    if (request.event === "getCashflowList" && request.data.pageSize === "20")
      return new Response("synthetic private rejection", { status: 403 });
    if (request.event === "lendingStatusList") lendingRequests++;
    if (request.event === "executionList" && request.data.isExOrder === "false") leverageRequests++;
    return gateway(input, init);
  });
  expect([leverageRequests, lendingRequests]).toEqual([0, 0]);
  const read = await readTerminal(data, "sbi-vc-trade", summary.runId);
  if (read.outcome !== "found") throw new Error("terminal missing");
  expect(read.manifest.units.find((unit) => unit.unitKey === "account")?.coverageStatus).toBe(
    "complete",
  );
  const leverage = read.manifest.units.filter((unit) =>
    unit.unitKey.startsWith("executions-leverage-"),
  );
  expect(leverage).toHaveLength(4);
  expect(
    leverage.every(
      (unit) =>
        unit.coverageStatus === "partial" &&
        unit.artifactCount === 0 &&
        unit.safeErrorCode === "leverage_execution_session_stopped",
    ),
  ).toBe(true);
});

test("a refused lending page changes neither the run nor its units", async () => {
  const lending = async (refused: boolean) => {
    const { summary, data } = await collect(async (input, init) =>
      refused && String(init?.body).includes("lendingStatusList")
        ? new Response("synthetic private rejection", { status: 403 })
        : gateway(input, init),
    );
    const read = await readTerminal(data, "sbi-vc-trade", summary.runId);
    if (read.outcome !== "found") throw new Error("terminal missing");
    const { units, providerOutcome, safeErrorCode, reports } = read.manifest;
    const answers = usageCheckAnswers({ reports }).filter((entry) =>
      ["lending", "wrap"].includes(entry.check),
    );
    return {
      run: { units, providerOutcome, safeErrorCode, failures: summary.failureCount },
      answers: answers.map((entry) => entry.result),
    };
  };
  const refused = await lending(true);
  expect(refused.answers).toEqual(["unreadable", "unreadable"]);
  const answered = await lending(false);
  expect(answered.answers).toEqual(["unused", "unused"]);
  expect(refused.run).toEqual(answered.run);
});

test("a refused leverage read stops the lending pages", async () => {
  let lendingRequests = 0;
  await collect(async (input, init) => {
    const body = String(init?.body);
    if (body.includes("lendingStatusList")) lendingRequests++;
    return body.includes('"isExOrder":"false"')
      ? new Response("synthetic private rejection", { status: 403 })
      : gateway(input, init);
  });
  expect(lendingRequests).toBe(0);
});

test.each(["cashflow-prefixed-unknown", "document-rejected", "document-unknown"])(
  "a prior %s stops leverage without guessing from an error prefix",
  async (scenario) => {
    let leverageRequests = 0;
    const { summary, data } = await collect(async (input, init) => {
      const request = JSON.parse(String(init?.body)) as {
        event: string;
        data: Record<string, unknown>;
      };
      if (
        scenario === "cashflow-prefixed-unknown" &&
        request.event === "getCashflowList" &&
        request.data.pageSize === "20"
      )
        throw new Error("cashflows_all_transport_failed");
      if (scenario.startsWith("document-") && request.event === "tradeReportList") {
        if (scenario === "document-rejected")
          return new Response("synthetic private rejection", { status: 403 });
        throw new Error("report_transport_failed");
      }
      if (request.event === "executionList" && request.data.isExOrder === "false")
        leverageRequests++;
      return gateway(input, init);
    });
    expect(leverageRequests).toBe(0);
    const read = await readTerminal(data, "sbi-vc-trade", summary.runId);
    if (read.outcome !== "found") throw new Error("terminal missing");
    expect(read.manifest.units.find((unit) => unit.unitKey === "account")?.coverageStatus).toBe(
      "complete",
    );
    const leverage = read.manifest.units.filter((unit) =>
      unit.unitKey.startsWith("executions-leverage-"),
    );
    expect(leverage).toHaveLength(4);
    expect(
      leverage.every(
        (unit) =>
          unit.coverageStatus === "partial" &&
          unit.artifactCount === 0 &&
          unit.safeErrorCode === "leverage_execution_session_stopped",
      ),
    ).toBe(true);
  },
);

test("a known local cashflow refusal still permits the four independent leverage captures", async () => {
  let leverageRequests = 0;
  const { summary, data } = await collect(async (input, init) => {
    const request = JSON.parse(String(init?.body)) as {
      event: string;
      data: Record<string, unknown>;
    };
    if (request.event === "getCashflowList" && request.data.pageSize === "20")
      return Response.json({
        meta: { status: "OK" },
        body: { list: [], pageSize: 20, pageNumber: 0, totalSize: 1, totalNumOfPages: 1 },
      });
    if (request.event === "executionList" && request.data.isExOrder === "false") leverageRequests++;
    return gateway(input, init);
  });
  expect(leverageRequests).toBe(4);
  const read = await readTerminal(data, "sbi-vc-trade", summary.runId);
  if (read.outcome !== "found") throw new Error("terminal missing");
  const leverage = read.manifest.units.filter((unit) =>
    unit.unitKey.startsWith("executions-leverage-"),
  );
  expect(
    leverage.every(
      (unit) =>
        unit.coverageStatus === "partial" &&
        unit.artifactCount === 1 &&
        unit.safeErrorCode === "leverage_execution_transport_unverified",
    ),
  ).toBe(true);
});

test.each([
  ["recent", "unspecified"],
  ["all", "full_snapshot"],
] as const)("a run of range %s states what it asked for", async (range, scopeKind) => {
  setSystemTime(new Date("2026-10-20T21:05:00Z"));
  try {
    const { summary, data } = await collect(gateway, range);
    const read = await readTerminal(data, "sbi-vc-trade", summary.runId);
    if (read.outcome !== "found") throw new Error("terminal missing");
    expect(read.manifest.requestedScope.scopeKind).toBe(scopeKind);
    const manifest = await data.get(summary.manifestKey);
    expect(JSON.parse(new TextDecoder().decode(await manifest!.arrayBuffer()))).toMatchObject({
      range,
    });
  } finally {
    setSystemTime();
  }
});
