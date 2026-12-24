import { describe, expect, test } from "bun:test";
import { capture, collect, JmbFailure, type MemberSession } from "../src/collection";
import { usageCheckAnswers } from "../../../packages/collection/src/index";
import { jalMileageBankRunPlan } from "../src/storage";
import { jmbFixture } from "../../../packages/parsers/test/jmb-fixture";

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
  async close() {},
};
const run = (over: Partial<MemberSession>, now = clock, signal?: AbortSignal) =>
  collect(startedAt, async () => ({ ...session, ...over }), now, signal);

describe("one JAL Mileage Bank inquiry", () => {
  test("becomes one complete run with the exact projection", async () => {
    const plan = await jalMileageBankRunPlan({ ...props, ...(await run({})) });
    expect(plan.run).toMatchObject({ providerOutcome: "success", coverageStatus: "complete" });
    expect(plan.run).not.toHaveProperty("safeErrorCode");
    expect(plan.run.transformations).toHaveLength(1);
    expect(plan.artifacts).toHaveLength(1);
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
    for (const code of ["detail-unsupported", "login-rejected", "verification-required"] as const) {
      const data = await run({
        read: async () => {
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
      expect(manifest.units[0]).toMatchObject({ artifactCount: 0, safeErrorCode: code });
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
        closeFailed: false,
      }),
    ).rejects.toThrow("noncanonical-jmb-capture");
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
