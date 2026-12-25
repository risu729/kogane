import { describe, expect, test } from "bun:test";
import { usageCheckAnswers } from "../../../packages/collection/src/index";
import { blockedRunManifest, buildSharedRunPlan } from "../src/shared-collection";
import type { SessionMaterial } from "../src/types";
import { readLendingUse, sbiVcUsageChecks, type LendingUse } from "../src/usage-checks";

const CHECKS = ["lending", "leverage-execution", "other-cash-flow", "staking-reward", "wrap"];
const capture = (dataset: string, body: unknown) => ({
  dataset,
  body: JSON.stringify({ meta: { status: "OK" }, body }),
});
const list = (rows: unknown[], totalSize: unknown = rows.length) => ({ list: rows, totalSize });
const flows = (
  view: "recent" | "historical",
  page: number,
  types: unknown[],
  currency: unknown = "JPY",
) =>
  capture(
    `cashflows-all-${view}-page-000${page}`,
    list(types.map((cashflowType) => ({ cashflowType, currency }))),
  );
const leverage = (rows: unknown[] = []) =>
  ["open-recent", "open-historical", "close-recent", "close-historical"].map((view, index) =>
    capture(`executions-leverage-${view}-page-0001`, list(index === 2 ? rows : [])),
  );
const UNUSED: LendingUse = { lending: "unused", wrap: "unused" };

/** Everything the owner used on 2026-12-24, and nothing else. */
const today = () => ({
  cashFlows: [
    flows("recent", 1, []),
    flows("historical", 1, ["REMITTANCE_DEPOSIT", "EXCHANGE", "COMMISSION"]),
    flows("historical", 2, ["REMITTANCE_WITHDRAW", "WITHDRAW_COMMISSION"]),
    flows("historical", 3, ["EXCHANGE", "COMMISSION"], "SYN"),
  ],
  positions: capture("position-summary", {}),
  leverage: leverage(),
  cashFlowsComplete: true,
  lendingUse: UNUSED as LendingUse | undefined,
});
/** The checks that are not unused, by name. */
function others(change: Partial<ReturnType<typeof today>>): Record<string, string> {
  const run = { ...today(), ...change };
  const answers = usageCheckAnswers({
    reports: sbiVcUsageChecks({
      captures: [...run.cashFlows, run.positions, ...run.leverage],
      cashFlowsComplete: run.cashFlowsComplete,
      ...(run.lendingUse === undefined ? {} : { lendingUse: run.lendingUse }),
    }),
  });
  expect(answers.map((entry) => entry.check).sort()).toEqual(CHECKS);
  return Object.fromEntries(
    answers
      .filter((entry) => entry.result !== "unused")
      .map((entry) => [entry.check, entry.result]),
  );
}

describe("the usage checks", () => {
  test("what the owner used so far reads as unused, with a total as a number or as digits", () => {
    expect(others({})).toEqual({});
    expect(
      others({ leverage: leverage().map((entry) => capture(entry.dataset, list([], "0"))) }),
    ).toEqual({});
  });

  test("a staking reward and any other new type of cash flow are told apart", () => {
    expect(others({ cashFlows: [flows("recent", 1, ["STAKING"])] })).toEqual({
      "staking-reward": "in_use",
    });
    expect(others({ cashFlows: [flows("recent", 1, ["SYNTHETIC_TYPE"])] })).toEqual({
      "other-cash-flow": "in_use",
    });
  });

  test("an unfinished cash-flow walk shows a use but never its absence", () => {
    const unreadable = { "other-cash-flow": "unreadable", "staking-reward": "unreadable" };
    expect(others({ cashFlowsComplete: false })).toEqual(unreadable);
    expect(others({ cashFlows: [flows("recent", 1, [1])] })).toEqual(unreadable);
    expect(others({ cashFlows: [capture("cashflows-all-recent-page-0001", null)] })).toEqual(
      unreadable,
    );
    expect(
      others({ cashFlowsComplete: false, cashFlows: [flows("recent", 1, ["STAKING"])] }),
    ).toEqual({ ...unreadable, "staking-reward": "in_use" });
    expect(
      others({ cashFlowsComplete: false, cashFlows: [flows("recent", 1, ["SYNTHETIC_TYPE"])] }),
    ).toEqual({ ...unreadable, "other-cash-flow": "in_use" });
  });

  test("a deposit, withdrawal or its fee in another currency than yen is a crypto transfer", () => {
    for (const type of ["REMITTANCE_DEPOSIT", "REMITTANCE_WITHDRAW", "WITHDRAW_COMMISSION"]) {
      expect(others({ cashFlows: [flows("historical", 1, [type], "SYN")] })).toEqual({
        "other-cash-flow": "in_use",
      });
      expect(others({ cashFlows: [flows("historical", 1, [type], null)] })).toEqual({
        "other-cash-flow": "unreadable",
        "staking-reward": "unreadable",
      });
    }
  });

  test("an open leveraged position is noticed even while every order list is empty", () => {
    expect(others({ positions: capture("position-summary", { synthetic: [] }) })).toEqual({
      "leverage-execution": "in_use",
    });
    expect(others({ positions: capture("position-summary", null) })).toEqual({
      "leverage-execution": "unreadable",
    });
  });

  test("a leverage order in one view is noticed; a missing view is unreadable", () => {
    expect(others({ leverage: leverage([{ synthetic: 1 }]) })).toEqual({
      "leverage-execution": "in_use",
    });
    expect(others({ leverage: leverage().slice(1) })).toEqual({
      "leverage-execution": "unreadable",
    });
  });

  test("a run that stopped before the lending pages could not tell", () => {
    expect(others({ lendingUse: undefined })).toEqual({
      lending: "unreadable",
      wrap: "unreadable",
    });
  });

  test("a run that never started answers unreadable for every check", async () => {
    const manifest = blockedRunManifest({
      schemaVersion: "synthetic-v1",
      runId: "synthetic-run",
      startedAt: "2099-09-01T21:05:00.000Z",
      completedAt: "2099-09-01T21:06:00.000Z",
      errorCode: "session_unhealthy",
    });
    const plan = await buildSharedRunPlan({
      manifest,
      manifestJson: JSON.stringify(manifest),
      captures: [],
      identity: { attemptId: "synthetic-attempt" },
    });
    const answers = usageCheckAnswers({ reports: plan.run.reports! });
    expect(answers.map((entry) => entry.check).sort()).toEqual(CHECKS);
    expect(new Set(answers.map((entry) => entry.result))).toEqual(new Set(["unreadable"]));
  });
});

const SEED: SessionMaterial = {
  cookies: {
    vctBffSid: "synthetic-sid",
    jSessionId: "synthetic-jsession",
    awsAlbApp: ["app0", "app1", "app2", "app3"],
    awsAlb: "synthetic-alb",
    awsAlbCors: "synthetic-cors",
  },
  secureKey: "synthetic-initial",
};

describe("the lending and wrap requests", () => {
  async function read(answers: (() => Response)[]) {
    const requests: { event: string; data: Record<string, unknown> }[] = [];
    const sessions: string[] = [];
    const result = await readLendingUse({
      session: SEED,
      onSession: async (session) => {
        sessions.push(session.secureKey);
      },
      fetcher: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)) as (typeof requests)[number]);
        return answers[requests.length - 1]!();
      },
    });
    return { result, requests, sessions };
  }
  const ok =
    (body: unknown, secureKey = "synthetic-next") =>
    () =>
      Response.json({ meta: { status: "OK", secureKey }, body });

  const empty = ok(list([]));

  test("both views of each kind are asked for, on the rotated session", async () => {
    const { result, requests, sessions } = await read(
      [1, 2, 3, 4].map((number) => ok(list([]), `synthetic-${number}`)),
    );
    expect(result).toEqual(UNUSED);
    expect(sessions).toEqual(["synthetic-1", "synthetic-2", "synthetic-3", "synthetic-4"]);
    const common = {
      pageSize: "15",
      pageNumber: "0",
      status: [],
      sortKey: "recruitingToDate",
      sortAsc: "false",
    };
    expect(requests).toEqual(
      [
        ["LENDING", "false", "synthetic-initial"],
        ["LENDING", "true", "synthetic-1"],
        ["WRAP", "false", "synthetic-2"],
        ["WRAP", "true", "synthetic-3"],
      ].map(([dalType, historical, secureKey]) => ({
        event: "lendingStatusList",
        data: { ...common, secureKey, dalType: [dalType], historical },
      })),
    );
  });

  test("a row or a positive total in either view is use; another shape is unreadable", async () => {
    expect((await read([ok(list([{}])), empty, ok(list([], 3))])).result).toEqual({
      lending: "in_use",
      wrap: "in_use",
    });
    expect((await read([ok({}), empty, empty, empty])).result).toEqual({
      lending: "unreadable",
      wrap: "unused",
    });
  });

  test("a refusal stops the reads and a request that never answers is given up", async () => {
    const refusal = () => new Response(null, { status: 403 });
    const late = await read([empty, empty, refusal]);
    expect(late.result).toEqual({ lending: "unused", wrap: "unreadable" });
    expect(late.requests).toHaveLength(3);
    const first = await read([refusal]);
    expect(first.result).toEqual({ lending: "unreadable", wrap: "unreadable" });
    expect(first.requests).toHaveLength(1);
    expect(
      await readLendingUse({
        session: SEED,
        onSession: async () => {},
        timeoutMs: 1,
        fetcher: (_input, init) =>
          new Promise((_resolve, reject) => {
            init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      }),
    ).toEqual({ lending: "unreadable", wrap: "unreadable" });
  });
});
