import { describe, expect, test } from "bun:test";
import { capture, collect, EposFailure, type MemberSession } from "../src/collection";
import { requestedTargets } from "../src/inquiry";
import { artifactKey, eposRunPlan, unitKey } from "../src/storage";
import { sample, startedAt } from "./fixture";

const clock = () => Date.parse(startedAt);
const props = {
  runId: crypto.randomUUID(),
  startedAt,
  completedAt: "2023-12-31T15:01:00.000Z",
  version: "epos-collector-v1",
};
const session: MemberSession = {
  async signIn() {},
  async read(target) {
    return sample(target);
  },
  async close() {},
};

describe("the bounded EPOS inquiry", () => {
  test("freezes the JST months and all five observed surfaces before login", async () => {
    const targets = requestedTargets(startedAt);
    expect(targets.map(unitKey)).toEqual([
      "usage:2024-01",
      "usage:2023-12",
      "usage:2023-11",
      "payments",
      "payment-history",
      "points",
      "prepaid-balance",
    ]);
    expect(targets.map(artifactKey)).toEqual([
      "usage/2024-01.json",
      "usage/2023-12.json",
      "usage/2023-11.json",
      "payments.json",
      "payment-history.json",
      "points.json",
      "prepaid-balance.json",
    ]);
    const response = await collect(startedAt, async () => session, clock);
    const plan = await eposRunPlan({ ...props, ...response });
    expect(plan.run.providerOutcome).toBe("success");
    expect(plan.run.transformations).toHaveLength(7);
    expect(plan.artifacts.map((a) => a.unitKey)).toEqual(targets.map(unitKey));
    expect(
      plan.artifacts.every(
        (a) => a.mediaType === "application/json" && a.role === "sanitized_provider_capture",
      ),
    ).toBe(true);
  });
  test("a rejected login is not retried and a close failure does not leak either exception", async () => {
    const calls: string[] = [];
    const response = await collect(
      startedAt,
      async () => ({
        signIn: async () => {
          calls.push("login");
          throw new Error("private-login");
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
    const plan = await eposRunPlan({ ...props, ...response });
    expect(plan.run.providerOutcome).toBe("failed");
    expect(plan.artifacts).toHaveLength(0);
    expect(JSON.stringify(plan)).not.toContain("private");
    expect(response.closeFailed).toBe(true);
  });
  test("an additional challenge ends every subsequent request and preserves earlier results", async () => {
    let count = 0;
    const response = await collect(
      startedAt,
      async () => ({
        ...session,
        async read(target) {
          if (++count === 3) throw new EposFailure("verification-required");
          return sample(target);
        },
      }),
      clock,
    );
    const plan = await eposRunPlan({ ...props, ...response });
    expect(count).toBe(3);
    expect(plan.artifacts).toHaveLength(2);
    expect(plan.run.providerOutcome).toBe("partial");
    expect(plan.run.units.slice(2).map((u) => u.safeErrorCode)).toEqual([
      "verification-required",
      ...Array(4).fill("not-attempted"),
    ]);
  });
  test("a missing month or an extra field fails only that unit, preserving valid empty data", async () => {
    const response = await collect(
      startedAt,
      async () => ({
        ...session,
        async read(target) {
          if (target.dataset === "monthly-usage" && target.month === "2023-12")
            throw new EposFailure("period-unavailable");
          if (target.dataset === "points") return { ...sample(target), name: "private" };
          return sample(target);
        },
      }),
      clock,
    );
    const plan = await eposRunPlan({ ...props, ...response });
    expect(plan.run.providerOutcome).toBe("partial");
    expect(plan.artifacts).toHaveLength(5);
    expect(plan.artifacts.some((a) => a.unitKey === "usage:2023-11")).toBe(true);
    expect(plan.run.units[1]?.safeErrorCode).toBe("period-unavailable");
    expect(plan.run.units[5]?.safeErrorCode).toBe("inquiry-unsupported");
    expect(JSON.stringify(response)).not.toContain("private");
  });
  test("refuses uncertain or repeated scopes before writing any data", async () => {
    const targets = requestedTargets(startedAt);
    const data = await collect(startedAt, async () => session, clock);
    const plan = () => eposRunPlan({ ...props, ...data });
    data.results[0] = data.results[1]!;
    await expect(plan()).rejects.toThrow("unexpected-epos-scope");
    data.results[0] = { target: targets[0]!, body: " " + JSON.stringify(sample(targets[0]!)) };
    await expect(plan()).rejects.toThrow("noncanonical-epos-capture");
    data.results.splice(0, 1);
    await expect(plan()).rejects.toThrow("missing-epos-scope");
    expect(() => capture(targets[0]!, sample(targets[1]!))).toThrow();
  });
  test("a lost lease closes the session before a second inquiry", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    await expect(
      collect(
        startedAt,
        async () => ({
          ...session,
          async read(target) {
            calls.push(target.dataset);
            controller.abort(new Error("lease-lost"));
            return sample(target);
          },
          async close() {
            calls.push("close");
          },
        }),
        clock,
        controller.signal,
      ),
    ).rejects.toThrow("lease-lost");
    expect(calls).toEqual(["monthly-usage", "close"]);
  });
  test("close is attempted on deadline and unattempted units stay unknown", async () => {
    let closed = 0;
    const data = await collect(
      startedAt,
      async () => ({
        ...session,
        async close() {
          closed++;
        },
      }),
      () => clock() + 150_000,
    );
    expect(closed).toBe(1);
    expect(data.results[0]).toMatchObject({ error: "run-deadline" });
    expect(
      data.results
        .slice(1)
        .every((result) => "error" in result && result.error === "not-attempted"),
    ).toBe(true);
  });
});
