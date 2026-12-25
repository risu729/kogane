import { describe, expect, test } from "bun:test";
import { capture, collect, WesterFailure, type MemberSession } from "../src/collection";
import { westerPointsRunPlan } from "../src/storage";
import { westerFixture } from "./markup";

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
  async close() {},
};
const run = (over: Partial<MemberSession>, now = clock, signal?: AbortSignal) =>
  collect(startedAt, async () => ({ ...session, ...over }), now, signal);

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
      westerPointsRunPlan({ ...props, result: { body }, closeFailed: false }),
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
