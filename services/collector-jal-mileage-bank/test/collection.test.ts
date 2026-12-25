import { describe, expect, test } from "bun:test";
import { capture, collect, JmbFailure, type MemberSession } from "../src/collection";
import { usageCheckAnswers } from "../../../packages/collection/src/index";
import { jalMileageBankRunPlan } from "../src/storage";
import { requestedMonths } from "../src/activity";
import { jmbActivityTable, jmbFixture } from "../../../packages/parsers/test/jmb-fixture";

const startedAt = "2096-03-01T00:00:00.000Z";
const clock = () => Date.parse(startedAt);
const props = {
  runId: crypto.randomUUID(),
  startedAt,
  completedAt: "2096-03-01T00:00:20.000Z",
  version: "jal-mileage-bank-collector-v1",
};
const session: MemberSession = {
  async signIn() {},
  read: async () => jmbFixture(),
  readActivity: async (whole) => jmbActivityTable(whole),
  async close() {},
};
const recent = { months: requestedMonths(startedAt, false), whole: false };
const every = { months: requestedMonths(startedAt, true), whole: true };
const run = (over: Partial<MemberSession>, now = clock, signal?: AbortSignal, asked = recent) =>
  collect(startedAt, asked, async () => ({ ...session, ...over }), now, signal);

describe("one JAL Mileage Bank inquiry", () => {
  test("becomes one complete run with the exact projection", async () => {
    const plan = await jalMileageBankRunPlan({ ...props, ...(await run({})) });
    expect(plan.run).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
    expect(plan.run).not.toHaveProperty("safeErrorCode");
    expect(plan.run.transformations).toHaveLength(4);
    expect(plan.artifacts.map(({ artifactKey, unitKey }) => [artifactKey, unitKey])).toEqual([
      ["miles-balance.json", "miles-balance"],
      ["miles-activity/2096-03.json", "miles-activity:2096-03"],
      ["miles-activity/2096-02.json", "miles-activity:2096-02"],
      ["miles-activity/2096-01.json", "miles-activity:2096-01"],
    ]);
    const [artifact] = plan.artifacts;
    expect(artifact).toMatchObject({
      artifactKey: "miles-balance.json",
      unitKey: "miles-balance",
      mediaType: "application/json",
      role: "sanitized_provider_capture",
    });
    if (artifact?.body.kind !== "bytes") throw new Error("bytes");
    expect(JSON.parse(new TextDecoder().decode(artifact.body.bytes))).toEqual(jmbFixture());
  });

  test("carries its closed reason on the run, the unit and the report", async () => {
    for (const code of ["login-rejected", "verification-required"] as const) {
      const data = await run({
        signIn: async () => {
          throw new JmbFailure(code);
        },
      });
      const { run: manifest, artifacts } = await jalMileageBankRunPlan({ ...props, ...data });
      expect(artifacts).toHaveLength(0);
      expect(manifest).toMatchObject({
        providerOutcome: "failed",
        coverageStatus: "unknown",
        safeErrorCode: code,
      });
      expect(manifest.units).toHaveLength(4);
      for (const unit of manifest.units)
        expect(unit).toMatchObject({ artifactCount: 0, safeErrorCode: code });
      expect(manifest.reports[0]).toMatchObject({ outcome: "failed", safeErrorCode: code });
    }
  });

  test("refuses a page value the reader does not accept, and stores nothing of it", async () => {
    const sample = jmbFixture();
    for (const value of [
      null,
      { ...sample, name: "private" },
      { ...sample, balance: [...sample.balance.slice(0, 2), "private"] },
      { ...sample, expiry: { ...sample.expiry, name: "private" } },
    ]) {
      const data = await run({ read: async () => value });
      expect(data.result).toEqual({ error: "detail-unsupported" });
      expect(JSON.stringify(await jalMileageBankRunPlan({ ...props, ...data }))).not.toContain(
        "private",
      );
    }
    const { body, expiryDisplay } = capture(sample);
    await expect(
      jalMileageBankRunPlan({
        ...props,
        result: { body: " " + body, expiryDisplay },
        activity: [],
        closeFailed: false,
      }),
    ).rejects.toThrow("noncanonical-jmb-capture");
  });

  test("a requested run shows the whole period once and stores all 13 months", async () => {
    const shown: boolean[] = [];
    const readActivity = async (whole: boolean) => {
      shown.push(whole);
      return jmbActivityTable(whole);
    };
    const data = await run({ readActivity }, clock, undefined, every);
    expect(shown).toEqual([false, true]);
    expect(data.activity).toHaveLength(13);
    const months = data.activity.map((row) => {
      if (!("body" in row)) throw new Error("body");
      return JSON.parse(row.body) as { month: string; opening: string; rows: string[][] };
    });
    expect(months.map(({ month, opening, rows }) => [month, opening, rows.length])).toEqual([
      ["2096-03", "1,500", 1],
      ["2096-02", "1,000", 3],
      ...["2096-01", "2095-12", "2095-11", "2095-10", "2095-09", "2095-08", "2095-07"].map(
        (month) => [month, "1,000", 0],
      ),
      ["2095-06", "900", 1],
      ...["2095-05", "2095-04", "2095-03"].map((month) => [month, "900", 0]),
    ]);
    const { run: manifest } = await jalMileageBankRunPlan({ ...props, ...data });
    expect(manifest).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
  });

  test("neither the balance nor the activity is lost with the other", async () => {
    const fails = (code: "detail-unsupported" | "activity-unavailable") => async () => {
      throw new JmbFailure(code);
    };
    const outcome = async (over: Partial<MemberSession>, asked = recent) => {
      const data = await run(over, clock, undefined, asked);
      const { run: manifest, artifacts } = await jalMileageBankRunPlan({ ...props, ...data });
      expect(manifest).toMatchObject({ providerOutcome: "partial", coverageStatus: "partial" });
      return [artifacts.length, manifest.safeErrorCode];
    };
    expect(await outcome({ read: fails("detail-unsupported") })).toEqual([3, "detail-unsupported"]);
    expect(await outcome({ readActivity: async () => null })).toEqual([1, "activity-unsupported"]);
    // The months the page opened with stay when the whole period doesn't come.
    const readActivity = async (whole: boolean) =>
      whole ? fails("activity-unavailable")() : jmbActivityTable();
    expect(await outcome({ readActivity }, every)).toEqual([5, "activity-unavailable"]);
    // The page came back with the period it opens with.
    expect(await outcome({ readActivity: async () => jmbActivityTable() }, every)).toEqual([
      5,
      "activity-unavailable",
    ]);
    // A later answer replaces the reason of an earlier one.
    const late = await run(
      { readActivity: async (whole) => (whole ? jmbActivityTable() : null) },
      clock,
      undefined,
      every,
    );
    expect(late.activity.at(-1)).toEqual({ month: "2095-03", error: "activity-unavailable" });
  });

  test("a table that lost a row, or shows another form, stores no month", async () => {
    const table = jmbActivityTable();
    const [opening, ...rows] = table.rows as [string[], ...string[][]];
    for (const value of [
      { ...table, headings: table.headings.toReversed() },
      { ...table, headings: table.headings.slice(1) },
      { ...table, title: "private" },
      { ...table, balance: ["（2096年03月01日現在）", "1,201マイル"] },
      { ...table, balance: ["2096年03月01日", "1,200マイル"] },
      { ...table, balance: ["（2096年02月28日現在）", "1,200マイル"] },
      { ...table, rows: [] },
      { ...table, rows },
      { ...table, rows: [opening, ...rows.slice(1)] },
      { ...table, rows: [opening, ...rows.slice(0, -1)] },
      { ...table, rows: [opening, ...rows, ["private"]] },
      { ...table, rows: [opening.with(1, "～2095年12月14日まで"), ...rows] },
      { ...table, rows: [opening.with(1, "～2095年11月31日まで"), ...rows] },
      { ...table, rows: [opening.with(1, "～2096年02月29日まで"), ...rows] },
      { ...table, rows: [opening.with(5, ""), ...rows] },
    ]) {
      const { activity } = await run({ readActivity: async () => value });
      expect(activity.map((row) => "error" in row && row.error)).toEqual(
        Array(3).fill("activity-unsupported"),
      );
      expect(JSON.stringify(activity)).not.toContain("private");
    }
  });

  test("the months a run asks for are months in Japan", () => {
    expect(requestedMonths("2095-12-31T14:59:59.999Z", false)).toEqual([
      "2095-12",
      "2095-11",
      "2095-10",
    ]);
    expect(requestedMonths("2095-12-31T15:00:00.000Z", true).at(-1)).toBe("2095-01");
    expect(() => requestedMonths("", false)).toThrow("invalid-jmb-start");
  });

  test("a page that shows expiring miles keeps its balance and says that they are unread", async () => {
    const sample = jmbFixture();
    sample.expiry.buckets[1] = ["2096/04/30", "300"];
    sample.expiry.lines = ["2096年04月 300マイル"];
    const { result } = await run({ read: async () => sample });
    expect(result).toMatchObject({ expiryDisplay: "unread" });
    if (!("body" in result)) throw new Error("body");
    expect(JSON.parse(result.body)).toEqual(sample);
  });

  test("the largest block the page can hand over still fits the parser", async () => {
    const sample = jmbFixture();
    sample.expiry.lines = Array.from({ length: 60 }, () => "九".repeat(200));
    sample.expiry.buckets = Array.from({ length: 60 }, () => ["九".repeat(20), "九".repeat(20)]);
    expect((await run({ read: async () => sample })).result).toMatchObject({
      expiryDisplay: "unread",
    });
  });

  test("each run says whether miles with an expiry date have appeared", async () => {
    const answer = async (read: () => Promise<unknown>) => {
      const { run: manifest } = await jalMileageBankRunPlan({ ...props, ...(await run({ read })) });
      return usageCheckAnswers(manifest);
    };
    const withMonth = (amount: string) => async () => {
      const sample = jmbFixture();
      sample.expiry.buckets[1] = ["2096/04/30", amount];
      return sample;
    };
    const unnamed = async () => ({ ...jmbFixture(), expiry: { lines: [], buckets: [] } });
    for (const [read, result] of [
      [session.read, "unused"],
      [withMonth("300"), "in_use"],
      [withMonth("1,300"), "in_use"],
      [withMonth(""), "unreadable"],
      [unnamed, "unreadable"],
      [async () => null, "unreadable"],
    ] as const)
      expect(await answer(read)).toEqual([{ check: "expiring-miles", scope: "", result }]);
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
    const plan = await jalMileageBankRunPlan({ ...props, ...data });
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
    const slow = await collect(
      startedAt,
      recent,
      async (proceed) => ({
        ...session,
        ...over,
        signIn: async () => {
          time += 150_000;
          proceed();
          calls.push("submit");
        },
      }),
      () => time,
    );
    expect(slow.result).toEqual({ error: "run-deadline" });
    expect(calls).toEqual(["close"]);
    calls.length = 0;
    time = clock();
    const late = await run({ ...over, signIn: async () => void (time += 150_000) }, () => time);
    expect(late.result).toEqual({ error: "run-deadline" });
    expect(calls).toEqual(["close"]);
  });
});
