import { describe, expect, test } from "bun:test";
import { capture, collect, RecruitFailure, type MemberSession } from "../src/collection";
import { INQUIRIES, sourceForCron, type Source } from "../src/inquiry";
import { recruitRunPlan } from "../src/storage";
import { sample } from "./markup";

const SOURCES = ["recruit-point", "ponta"] as const;
const startedAt = "2024-01-01T22:50:00.000Z";
const clock = () => Date.parse(startedAt);
const props = {
  runId: crypto.randomUUID(),
  startedAt,
  completedAt: "2024-01-01T22:51:00.000Z",
  version: "recruit-collector-v1",
};
const session = (source: Source): MemberSession => ({
  async signIn() {},
  async read() {
    return sample(source);
  },
  async close() {},
});

describe("one Recruit ID inquiry per run", () => {
  test("a trigger names one connection, and any other trigger none", () => {
    for (const source of SOURCES) expect(sourceForCron(INQUIRIES[source].cron)).toBe(source);
    expect(sourceForCron("0 0 * * *")).toBeNull();
  });
  test("a run stores its single page as the unit and artifact the parser reads", async () => {
    for (const [source, unit, artifact] of [
      ["recruit-point", "balances", "balances.json"],
      ["ponta", "balance", "balance.json"],
    ] as const) {
      const data = await collect(source, startedAt, async () => session(source), clock);
      const plan = await recruitRunPlan({ ...props, ...data, source });
      expect(plan.run).toMatchObject({
        source,
        producer: "collector-" + source,
        providerOutcome: "success",
        coverageStatus: "complete",
      });
      expect(plan.run.units).toEqual([
        { unitKey: unit, unitKind: "container", artifactCount: 1, coverageStatus: "complete" },
      ]);
      expect(plan.artifacts).toHaveLength(1);
      expect(plan.artifacts[0]).toMatchObject({
        artifactKey: artifact,
        unitKey: unit,
        role: "sanitized_provider_capture",
        mediaType: "application/json",
      });
    }
  });
  test("a rejected login is not retried, and neither exception reaches the terminal", async () => {
    const calls: string[] = [];
    const data = await collect(
      "ponta",
      startedAt,
      async () => ({
        signIn: async () => {
          calls.push("login");
          throw new RecruitFailure("login-unconfirmed");
        },
        read: async () => {
          calls.push("read");
        },
        close: async () => {
          calls.push("close");
          throw new Error("private-close");
        },
      }),
      clock,
    );
    expect(calls).toEqual(["login", "close"]);
    const plan = await recruitRunPlan({ ...props, ...data, source: "ponta" });
    expect(plan.run).toMatchObject({
      providerOutcome: "failed",
      coverageStatus: "unknown",
      safeErrorCode: "login-unconfirmed",
    });
    expect(plan.artifacts).toHaveLength(0);
    expect(plan.run.reports.map((row) => row.safeErrorCode)).toContain("browser-close-failed");
    expect(JSON.stringify(plan)).not.toContain("private");
  });
  test("an unlisted balance fails with its own code, any other content as unsupported", async () => {
    for (const [value, error] of [
      ["unlisted", "unlisted-balance"],
      [null, "inquiry-unsupported"],
      [{ ...sample("recruit-point"), name: "private" }, "inquiry-unsupported"],
      [sample("ponta"), "inquiry-unsupported"],
      [new Error("private"), "inquiry-unsupported"],
    ] as const) {
      const data = await collect(
        "recruit-point",
        startedAt,
        async () => ({
          ...session("recruit-point"),
          async read() {
            if (value instanceof Error) throw value;
            return value;
          },
        }),
        clock,
      );
      expect(data).toEqual({ error, closeFailed: false });
    }
  });
  test("nothing but the canonical projection of the same source can be stored", async () => {
    const plan = (body: string) =>
      recruitRunPlan({ ...props, source: "ponta", closeFailed: false, body });
    const body = capture("ponta", sample("ponta"));
    await expect(plan(" " + body)).rejects.toThrow("noncanonical-recruit-capture");
    await expect(plan(JSON.stringify(sample("recruit-point")))).rejects.toThrow(
      "inquiry-unsupported",
    );
  });
  test("a lost lease closes the browser before the page is read", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    await expect(
      collect(
        "recruit-point",
        startedAt,
        async () => ({
          async signIn() {
            controller.abort(new Error("lease-lost"));
          },
          async read() {
            calls.push("read");
          },
          async close() {
            calls.push("close");
          },
        }),
        clock,
        controller.signal,
      ),
    ).rejects.toThrow("lease-lost");
    expect(calls).toEqual(["close"]);
  });
  test("a page that stops answering ends the run at its deadline", async () => {
    let closed = 0;
    const data = await collect(
      "ponta",
      startedAt,
      async () => ({
        ...session("ponta"),
        read: () => new Promise(() => {}),
        async close() {
          closed++;
        },
      }),
      () => clock() + 149_950,
    );
    expect(data).toEqual({ error: "run-deadline", closeFailed: false });
    expect(closed).toBe(1);
  });
  test("no login starts after the deadline", async () => {
    const calls: string[] = [];
    const data = await collect(
      "ponta",
      startedAt,
      async () => ({
        ...session("ponta"),
        async signIn() {
          calls.push("login");
        },
        async close() {
          calls.push("close");
        },
      }),
      () => clock() + 150_000,
    );
    expect(data).toEqual({ error: "run-deadline", closeFailed: false });
    expect(calls).toEqual(["close"]);
  });
});
