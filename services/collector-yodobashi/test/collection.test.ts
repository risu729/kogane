import { expect, test } from "bun:test";
import {
  usageCheckAnswers,
  type UsageCheckResult,
} from "../../../packages/collection/src/usage-check";
import { yodobashiFixture } from "../../../packages/parsers/test/yodobashi-fixture";
import {
  capture,
  collect,
  type History,
  type MemberSession,
  YodobashiFailure,
} from "../src/collection";
import { yodobashiRunPlan } from "../src/storage";

const startedAt = "2096-03-01T00:00:00.000Z";
const clock = () => Date.parse(startedAt);
const props = {
  runId: "synthetic-run",
  startedAt,
  completedAt: "2096-03-01T00:01:00.000Z",
  version: "yodobashi-collector-v1",
};

function member(calls: string[], overrides: Partial<MemberSession> = {}): MemberSession {
  return {
    signIn: async () => void calls.push("sign-in"),
    readBalance: async () => {
      calls.push("balance");
      return yodobashiFixture();
    },
    readHistory: async () => {
      calls.push("history");
      return "empty";
    },
    close: async () => void calls.push("close"),
    ...overrides,
  };
}

test("one run signs in once, keeps the balance and then looks at the history", async () => {
  const calls: string[] = [];
  const data = await collect(startedAt, async () => member(calls), clock);
  expect(calls).toEqual(["sign-in", "balance", "history", "close"]);
  const plan = await yodobashiRunPlan({ ...props, ...data });
  expect(plan.run).toMatchObject({
    source: "yodobashi",
    producer: "collector-yodobashi",
    providerOutcome: "success",
    coverageStatus: "complete",
  });
  expect(plan.artifacts.map((artifact) => [artifact.artifactKey, artifact.role])).toEqual([
    ["balance.json", "sanitized_provider_capture"],
  ]);
  expect(usageCheckAnswers(plan.run)).toEqual([
    { check: "point-history", scope: "", result: "unused" },
  ]);
});

test("uncollected or unreadable history is reported without hiding the balance", async () => {
  const states: [History, UsageCheckResult][] = [
    ["activity", "in_use"],
    ["sign-in-required", "unreadable"],
    ["unknown", "unreadable"],
  ];
  for (const [state, result] of states) {
    const data = await collect(
      startedAt,
      async () => member([], { readHistory: async () => state }),
      clock,
    );
    const { run, artifacts } = await yodobashiRunPlan({ ...props, ...data });
    expect(run.providerOutcome).toBe("success");
    expect(artifacts).toHaveLength(1);
    expect(usageCheckAnswers(run)).toMatchObject([{ check: "point-history", result }]);
    // Parser admission reads the terminal reports only.
    expect(
      run.reports.filter((report) => report.reportKind === "terminal").map((r) => r.outcome),
    ).toEqual(["success", "success"]);
  }
  const thrown = await collect(
    startedAt,
    async () =>
      member([], {
        readHistory: async () => {
          throw new Error("private");
        },
      }),
    clock,
  );
  expect(thrown).toMatchObject({ history: "unknown", closeFailed: false });
  expect("body" in thrown.balance).toBe(true);
});

test("a failed sign-in is not repeated and stores no value", async () => {
  const calls: string[] = [];
  const data = await collect(
    startedAt,
    async () =>
      member(calls, {
        signIn: async () => {
          calls.push("sign-in");
          throw new Error("private-login");
        },
        close: async () => {
          calls.push("close");
          throw new Error("private-close");
        },
      }),
    clock,
  );
  expect(calls).toEqual(["sign-in", "close"]);
  expect(data).toEqual({
    balance: { error: "navigation-failed" },
    history: "not-attempted",
    closeFailed: true,
  });
  const plan = await yodobashiRunPlan({ ...props, ...data });
  expect(plan.run.providerOutcome).toBe("failed");
  expect(plan.artifacts).toHaveLength(0);
  expect(plan.run.units[0]).toMatchObject({ artifactCount: 0, coverageStatus: "unknown" });
  expect(plan.run.reports.some((report) => report.reportRef === "browser-close")).toBe(true);
  expect(JSON.stringify(plan)).not.toContain("private");
});

test("closed reasons pass through and an unknown value is never stored", async () => {
  const failing = (code: "verification-required" | "access-refused") =>
    collect(
      startedAt,
      async () =>
        member([], {
          signIn: async () => {
            throw new YodobashiFailure(code);
          },
        }),
      clock,
    );
  for (const code of ["verification-required", "access-refused"] as const)
    expect((await failing(code)).balance).toEqual({ error: code });
  for (const value of [
    null,
    { ...yodobashiFixture(), amount: "0" },
    { ...yodobashiFixture(), amount: "1,200" },
    { ...yodobashiFixture(), name: "private" },
  ]) {
    const calls: string[] = [];
    const data = await collect(
      startedAt,
      async () => member(calls, { readBalance: async () => value }),
      clock,
    );
    expect(data.balance).toEqual({ error: "balance-unsupported" });
    expect(calls).toEqual(["sign-in", "close"]);
  }
});

test("only the canonical capture may be written", async () => {
  const body = capture(yodobashiFixture());
  await expect(
    yodobashiRunPlan({
      ...props,
      balance: { body: " " + body },
      history: "empty",
      closeFailed: false,
    }),
  ).rejects.toThrow("noncanonical-yodobashi-capture");
});

test("the deadline stops before the sign-in, or before the history", async () => {
  const late: string[] = [];
  const data = await collect(
    startedAt,
    async () => member(late),
    () => clock() + 120_000,
  );
  expect(late).toEqual(["close"]);
  expect(data.balance).toEqual({ error: "run-deadline" });

  let reads = 0;
  const slow: string[] = [];
  const kept = await collect(
    startedAt,
    async () => member(slow),
    () => clock() + (reads++ ? 120_000 : 0),
  );
  expect(slow).toEqual(["sign-in", "balance", "close"]);
  expect(kept.history).toBe("not-attempted");
  expect("body" in kept.balance).toBe(true);
});

test("a lost lease closes the browser and reports nothing", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  await expect(
    collect(
      startedAt,
      async () =>
        member(calls, {
          readBalance: async () => {
            controller.abort(new Error("lease-lost"));
            return yodobashiFixture();
          },
        }),
      clock,
      controller.signal,
    ),
  ).rejects.toThrow("lease-lost");
  expect(calls).toEqual(["sign-in", "close"]);
});
