import { describe, expect, test } from "bun:test";
import { capture, collect, WesterFailure, type MemberSession } from "../src/collection";
import { requestedMonths } from "../src/history";
import { westerPointsRunPlan } from "../src/storage";
import { westerFixture, westerHistoryMonth } from "./markup";

const startedAt = "2096-03-01T00:00:00.000Z";
const clock = () => Date.parse(startedAt);
const props = {
  runId: crypto.randomUUID(),
  startedAt,
  completedAt: "2096-03-01T00:00:20.000Z",
  version: "wester-points-collector-v1",
};
const session: MemberSession = {
  async signIn() {},
  read: async () => westerFixture(),
  readMonth: async (month) => (month === "2096-02" ? westerHistoryMonth().rows : []),
  async close() {},
};
const run = (
  over: Partial<MemberSession>,
  now = clock,
  signal?: AbortSignal,
  months: string[] = [],
) => collect(startedAt, months, async () => ({ ...session, ...over }), now, signal);

describe("one WESTER Points inquiry", () => {
  test("becomes one complete run with the exact projection", async () => {
    const plan = await westerPointsRunPlan({ ...props, ...(await run({})) });
    expect(plan.run).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
    expect(plan.run).not.toHaveProperty("safeErrorCode");
    expect(plan.run.transformations).toHaveLength(1);
    expect(plan.artifacts).toHaveLength(1);
    const [artifact] = plan.artifacts;
    expect(artifact).toMatchObject({
      artifactKey: "points-balance.json",
      unitKey: "points-balance",
      mediaType: "application/json",
      role: "sanitized_provider_capture",
    });
    if (artifact?.body.kind !== "bytes") throw new Error("bytes");
    expect(JSON.parse(new TextDecoder().decode(artifact.body.bytes))).toEqual(westerFixture());
  });

  test("carries its closed reason on the run, the unit and the report", async () => {
    for (const code of ["limited-points", "unknown-section", "verification-required"] as const) {
      const data = await run({
        read: async () => {
          throw new WesterFailure(code);
        },
      });
      const { run: manifest, artifacts } = await westerPointsRunPlan({ ...props, ...data });
      expect(artifacts).toHaveLength(0);
      expect(manifest).toMatchObject({
        providerOutcome: "failed",
        coverageStatus: "unknown",
        safeErrorCode: code,
      });
      expect(manifest.units[0]).toMatchObject({ artifactCount: 0, safeErrorCode: code });
      expect(manifest.reports[0]).toMatchObject({ outcome: "failed", safeErrorCode: code });
    }
  });

  test("refuses a page value the reader does not accept, and stores nothing of it", async () => {
    const sample = westerFixture();
    for (const value of [
      null,
      { ...sample, name: "private" },
      { ...sample, sections: sample.sections.slice(0, 2) },
      { ...sample, sections: [{ ...sample.sections[0]!, heading: "private" }] },
    ]) {
      const data = await run({ read: async () => value });
      expect(data.result).toEqual({ error: "inquiry-unsupported" });
      expect(JSON.stringify(await westerPointsRunPlan({ ...props, ...data }))).not.toContain(
        "private",
      );
    }
    const body = " " + capture(sample);
    await expect(
      westerPointsRunPlan({ ...props, result: { body }, history: [], closeFailed: false }),
    ).rejects.toThrow("noncanonical-wester-capture");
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
    const plan = await westerPointsRunPlan({ ...props, ...data });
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
    expect(late.result).toEqual({ error: "run-deadline" });
    expect(calls).toEqual(["close"]);
  });
});

describe("the history", () => {
  const months = ["2096-03", "2096-02", "2096-01"];
  const february = JSON.stringify(westerHistoryMonth());

  test("a scheduled run asks for 3 months in Japan and a requested one for all 13", () => {
    expect(requestedMonths("2096-01-31T15:00:00.000Z", false)).toEqual([
      "2096-02",
      "2096-01",
      "2095-12",
    ]);
    const all = requestedMonths("2096-01-31T14:59:59.000Z", true);
    expect([all.length, all[0], all.at(-1)]).toEqual([13, "2096-01", "2095-01"]);
  });

  test("becomes one unit for each month, also for one without rows", async () => {
    const plan = await westerPointsRunPlan({
      ...props,
      ...(await run({}, clock, undefined, months)),
    });
    expect(plan.run).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
    expect(plan.artifacts.map(({ unitKey, artifactKey }) => [unitKey, artifactKey])).toEqual([
      ["points-balance", "points-balance.json"],
      ...months.map((month) => ["points-history:" + month, `points-history/${month}.json`]),
    ]);
    const bodies = plan.artifacts.map(({ body }) =>
      body.kind === "bytes" ? new TextDecoder().decode(body.bytes) : "",
    );
    expect(bodies[2]).toBe(february);
    expect(JSON.parse(bodies[1]!)).toEqual({
      heading: "WESTERポイント履歴",
      month: "2096-03",
      rows: [],
    });
  });

  test("a failed month costs neither the balance nor the next month, and the reverse", async () => {
    const readMonth = async (month: string) => {
      if (month === "2096-03") throw new WesterFailure("history-paged");
      if (month === "2096-01") return [["2096/01/10", "架空鉄道", "private", "0 P", ""]];
      return westerHistoryMonth().rows;
    };
    const one = await run({ readMonth }, clock, undefined, months);
    expect(one.history).toEqual([
      { month: "2096-03", error: "history-paged" },
      { month: "2096-02", body: february },
      { month: "2096-01", error: "history-unsupported" },
    ]);
    const plan = await westerPointsRunPlan({ ...props, ...one });
    expect(plan.run).toMatchObject({
      providerOutcome: "partial",
      coverageStatus: "partial",
      safeErrorCode: "history-paged",
    });
    expect(plan.artifacts).toHaveLength(2);
    expect(JSON.stringify(plan)).not.toContain("private");
    const read = async () => {
      throw new WesterFailure("limited-points");
    };
    const other = await run({ read }, clock, undefined, months);
    const { run: manifest } = await westerPointsRunPlan({ ...props, ...other });
    expect(manifest).toMatchObject({ providerOutcome: "partial", safeErrorCode: "limited-points" });
    expect(manifest.units.map((unit) => unit.artifactCount)).toEqual([0, 1, 1, 1]);
  });

  test("a failed sign-in fails every month, and the deadline the rest", async () => {
    const signIn = async () => {
      throw new WesterFailure("login-unconfirmed");
    };
    const failed = await run({ signIn }, clock, undefined, months);
    expect(failed.history).toEqual(
      months.map((month) => ({ month, error: "login-unconfirmed" as const })),
    );
    expect((await westerPointsRunPlan({ ...props, ...failed })).run.providerOutcome).toBe("failed");
    let time = clock();
    const readMonth = async () => {
      time += 240_000;
      return [];
    };
    const late = await run({ readMonth }, () => time, undefined, months);
    expect(late.history.map((row) => ("error" in row ? row.error : "stored"))).toEqual([
      "stored",
      "run-deadline",
      "run-deadline",
    ]);
  });

  test("a lost lease in the middle of a month ends the run and closes the browser", async () => {
    const controller = new AbortController();
    let closes = 0;
    const over = {
      readMonth: async () => {
        controller.abort(new Error("lease-lost"));
        return [];
      },
      close: async () => void closes++,
    };
    await expect(run(over, clock, controller.signal, months)).rejects.toThrow("lease-lost");
    expect(closes).toBe(1);
  });

  test("a stored month must be the reader's own form", async () => {
    const data = await run({});
    const history = [{ month: "2096-02", body: february + " " }];
    await expect(westerPointsRunPlan({ ...props, ...data, history })).rejects.toThrow(
      "noncanonical-wester-capture",
    );
  });
});
