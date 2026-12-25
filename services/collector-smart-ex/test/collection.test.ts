import { describe, expect, test } from "bun:test";
import {
  smartExBalance,
  smartExEmptyMonth,
  smartExMonth,
  smartExUsage,
} from "../../../packages/parsers/test/smart-ex-fixture";
import { usageCheckReport } from "../../../packages/collection/src/index";
import { capture, collect, SmartExFailure, type MemberSession } from "../src/collection";
import { smartExRunPlan } from "../src/storage";
import { artifactKey, requestedTargets, unitKey, type Target } from "../src/targets";

// 09:00 on the first of March in Japan is still February in UTC.
const startedAt = "2096-02-29T23:00:00.000Z";
const clock = () => Date.parse(startedAt);
const recent = requestedTargets(startedAt, false);
const props = {
  runId: crypto.randomUUID(),
  startedAt,
  completedAt: "2096-02-29T23:00:20.000Z",
  version: "smart-ex-collector-v1",
};
const page = (target: Target): unknown =>
  target.dataset === "usage-history"
    ? smartExUsage()
    : target.dataset === "points-balance"
      ? smartExBalance()
      : target.month === "2096-02"
        ? smartExMonth()
        : smartExEmptyMonth(target.month.replace("-", "/"));
const session: MemberSession = {
  async signIn() {},
  read: async (target) => page(target),
  async close() {},
};
const run = (over: Partial<MemberSession> = {}, now = clock, signal?: AbortSignal) =>
  collect(startedAt, recent, async () => ({ ...session, ...over }), now, signal);

describe("what a run asks for", () => {
  test("a scheduled run reads the usage history, the balance and three months in Japan, newest first", () => {
    expect(recent.map(unitKey)).toEqual([
      "usage-history",
      "points-balance",
      "points-history:2096-03",
      "points-history:2096-02",
      "points-history:2096-01",
    ]);
    expect(recent.map(artifactKey)).toEqual([
      "usage-history.json",
      "points-balance.json",
      "points-history/2096-03.json",
      "points-history/2096-02.json",
      "points-history/2096-01.json",
    ]);
  });
  test("a requested run reads the 12 months the page offers", () => {
    const every = requestedTargets(startedAt, true).map(unitKey);
    expect(every).toHaveLength(14);
    expect(every.at(-1)).toBe("points-history:2095-04");
    expect(new Set(every).size).toBe(14);
  });
});

describe("one Smart EX run", () => {
  test("stores each projection under its own unit", async () => {
    const plan = await smartExRunPlan({ ...props, ...(await run()) });
    expect(plan.run).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
    expect(plan.run).not.toHaveProperty("safeErrorCode");
    expect(plan.artifacts.map((artifact) => [artifact.unitKey, artifact.artifactKey])).toEqual(
      recent.map((target) => [unitKey(target), artifactKey(target)]),
    );
    const stored = plan.artifacts.map((artifact) => {
      if (artifact.body.kind !== "bytes") throw new Error("bytes");
      return JSON.parse(new TextDecoder().decode(artifact.body.bytes));
    });
    expect(stored).toEqual(recent.map(page));
  });

  test("a month with more pages than the one read does not claim to be complete", async () => {
    const read = async (target: Target) =>
      target === recent[3] ? { ...smartExMonth(), pagerItems: 2 } : page(target);
    const plan = await smartExRunPlan({ ...props, ...(await run({ read })) });
    expect(plan.run).toMatchObject({ providerOutcome: "success", coverageStatus: "partial" });
    expect(plan.run.units.map((unit) => unit.coverageStatus)).toEqual([
      "complete",
      "complete",
      "complete",
      "partial",
      "complete",
    ]);
  });

  test("tells whether the history holds what the parser does not read", async () => {
    const answer = async (read: MemberSession["read"]) => {
      const plan = await smartExRunPlan({ ...props, ...(await run({ read })) });
      return plan.run.reports.find((report) => report.reportKind === "usage-check");
    };
    const february = (value: unknown) => async (target: Target) =>
      target === recent[3] ? value : page(target);
    const month = smartExMonth();
    const used = { ...month, rows: [{ ...month.rows[0]!, action: "利用", amount: "-10" }] };
    expect(await answer(february(month))).toEqual(
      usageCheckReport("unread-points-history", "unused"),
    );
    for (const value of [used, { ...month, pagerItems: 2 }])
      expect(await answer(february(value))).toEqual(
        usageCheckReport("unread-points-history", "in_use"),
      );
    expect(await answer(february(null))).toEqual(
      usageCheckReport("unread-points-history", "unreadable"),
    );
  });

  test("a page in another form loses only its own scope", async () => {
    const data = await run({
      read: async (target) => (target.dataset === "points-balance" ? null : page(target)),
    });
    const { run: manifest, artifacts } = await smartExRunPlan({ ...props, ...data });
    expect(artifacts).toHaveLength(4);
    expect(manifest).toMatchObject({
      providerOutcome: "partial",
      coverageStatus: "partial",
      safeErrorCode: "inquiry-unsupported",
    });
    expect(manifest.units[1]).toMatchObject({
      artifactCount: 0,
      safeErrorCode: "inquiry-unsupported",
    });
    expect(manifest.reports[1]).toMatchObject({ outcome: "failed" });
  });

  test("a lost session ends the run with its reason, and the rest was not attempted", async () => {
    const data = await run({
      read: async (target) => {
        if (target.dataset === "points-history") throw new SmartExFailure("session-ended");
        return page(target);
      },
    });
    expect(data.results.map((result) => ("error" in result ? result.error : "stored"))).toEqual([
      "stored",
      "stored",
      "session-ended",
      "not-attempted",
      "not-attempted",
    ]);
    const { run: manifest } = await smartExRunPlan({ ...props, ...data });
    expect(manifest).toMatchObject({ providerOutcome: "partial", safeErrorCode: "session-ended" });
  });

  test("a rejected sign-in is not retried, and no exception text is kept", async () => {
    const calls: string[] = [];
    const data = await run({
      signIn: async () => {
        calls.push("login");
        throw new Error("private-login");
      },
      read: async () => void calls.push("read"),
      close: async () => {
        calls.push("close");
        throw new Error("private-close");
      },
    });
    expect(calls).toEqual(["login", "close"]);
    const plan = await smartExRunPlan({ ...props, ...data });
    expect(plan.run).toMatchObject({ providerOutcome: "failed", coverageStatus: "unknown" });
    expect(JSON.stringify(plan)).not.toContain("private");
    expect(plan.run.reports.map((report) => report.safeErrorCode)).toContain(
      "browser-close-failed",
    );
  });

  test("a lost lease and the deadline both close the browser before the next step", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const over = {
      signIn: async () => {
        calls.push("login");
        controller.abort(new Error("lease-lost"));
      },
      read: async () => void calls.push("read"),
      close: async () => void calls.push("close"),
    };
    await expect(run(over, clock, controller.signal)).rejects.toThrow("lease-lost");
    expect(calls).toEqual(["login", "close"]);
    calls.length = 0;
    let time = clock();
    const late = await run({ ...over, signIn: async () => void (time += 240_000) }, () => time);
    expect(late.results[0]).toMatchObject({ error: "run-deadline" });
    expect(calls).toEqual(["close"]);
  });
});

describe("what may be stored of a page", () => {
  const [usage, balance, , month] = recent as [Target, Target, Target, Target];
  test("a row the parser does not read yet is stored as displayed", () => {
    const value = smartExMonth();
    const used = {
      ...value,
      pagerItems: 2,
      rows: [{ ...value.rows[0]!, action: "利用", amount: "-10", reason: "" }],
    };
    expect(JSON.parse(capture(month, used))).toEqual(used);
    const bought = smartExUsage();
    bought.reservations[0]!.rows[0]!.kind = "変更";
    expect(JSON.parse(capture(usage, bought))).toEqual(bought);
  });
  test("a key, month or text outside the projection is refused", async () => {
    const shown = smartExBalance();
    const rows = smartExMonth();
    const bought = smartExUsage();
    const trip = bought.reservations[0]!;
    const bad: [Target, unknown][] = [
      [balance, null],
      [balance, { ...shown, memberName: "private" }],
      [balance, { ...shown, categories: [{ ...shown.categories[0]!, memberId: "private" }] }],
      [balance, { ...shown, amount: 1350 }],
      [balance, { ...shown, label: "private\u0000" }],
      [balance, { ...shown, label: "private".repeat(200) }],
      [month, smartExEmptyMonth("2096/01")],
      [usage, { ...bought, memberName: "private" }],
      [usage, { ...bought, reservations: [{ ...trip, train: "private" }] }],
      [usage, { ...bought, reservations: [{ ...trip, rows: [{ ...trip.rows[0]!, card: "" }] }] }],
      [month, { ...rows, pagerItems: null }],
      [month, { ...rows, rows: [{ ...rows.rows[0]!, memberId: "private" }] }],
      [month, { ...rows, rows: Array.from({ length: 1001 }, () => rows.rows[0]) }],
    ];
    for (const [target, value] of bad)
      expect(() => capture(target, value)).toThrow("inquiry-unsupported");
    const body = " " + capture(balance, shown);
    await expect(
      smartExRunPlan({ ...props, results: [{ target: balance, body }], closeFailed: false }),
    ).rejects.toThrow("noncanonical-smart-ex-capture");
  });
});
