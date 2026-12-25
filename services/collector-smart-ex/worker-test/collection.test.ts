import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import {
  smartExBalance,
  smartExEmptyMonth,
  smartExUsage,
} from "../../../packages/parsers/test/smart-ex-fixture";
import { SmartExFailure } from "../src/collection";
import type { Target } from "../src/targets";
import worker, { alarmCollection } from "../src/worker";

const launched = async () => ({
  signIn: async () => {},
  read: async (target: Target): Promise<unknown> =>
    target.dataset === "usage-history"
      ? smartExUsage()
      : target.dataset === "points-balance"
        ? smartExBalance()
        : smartExEmptyMonth(target.month.replace("-", "/")),
  close: async () => {},
});
async function terminalOf(result: { runIds: string[] }) {
  const terminal = await readTerminal(env.DATA, "smart-ex", result.runIds[0]!);
  if (terminal.outcome !== "found") throw new Error("missing-smart-ex-terminal");
  return terminal.manifest;
}

test("the health response carries no binding or credential", async () => {
  const get = (query = "") => worker.fetch(new Request("https://worker.test/health" + query), env);
  expect(await (await get()).json()).toEqual({
    ok: true,
    source: "smart-ex",
    schemaVersion: "smart-ex-collector-v1",
    releaseSha: "0".repeat(40),
  });
  expect((await get("?collect=true")).status).toBe(404);
});

test("stores each inquiry of the run and logs no value", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    for (const [everyMonth, units] of [
      [false, 5],
      [true, 14],
    ] as const) {
      const result = await alarmCollection(env, everyMonth, { launch: launched });
      expect(result).toMatchObject({ status: "completed", failureCode: null });
      const manifest = await terminalOf(result);
      expect(manifest).toMatchObject({
        source: "smart-ex",
        producer: "collector-smart-ex",
        providerOutcome: "success",
      });
      expect(manifest.artifacts).toHaveLength(units);
      await verifyReferencedObjects(env.DATA, manifest);
    }
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(
      /9000000001|synthpw1|1,350|1,230|12,340|2097\/03/u,
    );
  } finally {
    logs.mockRestore();
  }
});

test("a verification request fails the run under its own code", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, false, {
      launch: async () => ({
        ...(await launched()),
        signIn: async () => {
          throw new SmartExFailure("verification-required");
        },
        close: async () => {
          throw new Error("synthetic");
        },
      }),
    });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({
      providerOutcome: "failed",
      safeErrorCode: "verification-required",
    });
    expect(manifest.artifacts).toHaveLength(0);
    expect(manifest.reports.map((row) => row.safeErrorCode)).toContain("browser-close-failed");
    expect(JSON.stringify(logs.mock.calls)).toContain("verification-required");
  } finally {
    logs.mockRestore();
  }
});

test("an unconfigured Worker starts no browser", async () => {
  const launch = vi.fn(launched);
  for (const key of ["SMART_EX_ID", "SMART_EX_PASSWORD"]) {
    const result = await alarmCollection({ ...env, [key]: "" }, false, { launch });
    expect(result.status).toBe("failed");
    expect((await terminalOf(result)).safeErrorCode).toBe("not-configured");
  }
  expect(launch).not.toHaveBeenCalled();
});

test("a write failure yields no reference to an unwritten terminal", async () => {
  const result = await alarmCollection(env, false, {
    launch: launched,
    persist: async () => {
      throw new Error("private");
    },
  });
  expect(result).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
});
