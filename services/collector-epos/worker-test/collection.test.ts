import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { createHandler } from "../src/worker";
import { EposFailure } from "../src/collection";
import { sample } from "../test/fixture";

function setup() {
  return {
    signIn: async () => {},
    read: async (target: Parameters<typeof sample>[0]) => sample(target),
    close: async () => {},
  };
}
test("the health response carries no binding or credential", async () => {
  const response = await createHandler().fetch(new Request("https://worker.test/health"), env);
  expect(await response.json()).toEqual({
    ok: true,
    source: "epos",
    schemaVersion: "epos-collector-v1",
    releaseSha: "0".repeat(40),
  });
  expect(
    (await createHandler().fetch(new Request("https://worker.test/health?collect=true"), env))
      .status,
  ).toBe(404);
});

test("stores all seven independently verifiable scopes and never logs their values", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await createHandler({ launch: async () => setup() }).alarmCollection(env);
    expect(result.status).toBe("completed");
    expect(result.runIds).toHaveLength(1);
    const terminal = await readTerminal(env.DATA, "epos", result.runIds[0]!);
    if (terminal.outcome !== "found") throw new Error("missing-epos-terminal");
    expect(terminal.manifest).toMatchObject({
      source: "epos",
      producer: "collector-epos",
      providerOutcome: "success",
    });
    expect(terminal.manifest.units).toHaveLength(7);
    expect(terminal.manifest.artifacts).toHaveLength(7);
    await verifyReferencedObjects(env.DATA, terminal.manifest);
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(
      /SYNTHETIC|syntheticuser|syntheticpassword|1,234|2024年/u,
    );
  } finally {
    logs.mockRestore();
  }
});

test("a failed payment inquiry leaves six captures, and a failed browser close is explicit", async () => {
  const result = await createHandler({
    launch: async () => ({
      ...setup(),
      read: async (target) => {
        if (target.dataset === "payments") return {};
        return sample(target);
      },
      close: async () => {
        throw new Error("synthetic");
      },
    }),
  }).alarmCollection(env);
  expect(result.status).toBe("completed");
  const terminal = await readTerminal(env.DATA, "epos", result.runIds[0]!);
  if (terminal.outcome !== "found") throw new Error("missing-epos-terminal");
  expect(terminal.manifest.providerOutcome).toBe("partial");
  expect(terminal.manifest.artifacts).toHaveLength(6);
  expect(terminal.manifest.units.find((row) => row.unitKey === "payments")).toMatchObject({
    artifactCount: 0,
    coverageStatus: "unknown",
    safeErrorCode: "inquiry-unsupported",
  });
  expect(
    terminal.manifest.reports.some((row) => row.safeErrorCode === "browser-close-failed"),
  ).toBe(true);
});

test("an unconfigured Worker cannot start a browser or attempt a login", async () => {
  const launch = vi.fn(async () => setup());
  for (const key of ["EPOS_USER_ID", "EPOS_PASSWORD"]) {
    const result = await createHandler({ launch }).alarmCollection({ ...env, [key]: "" });
    expect(result.status).toBe("failed");
    expect(launch).not.toHaveBeenCalled();
    const terminal = await readTerminal(env.DATA, "epos", result.runIds[0]!);
    if (terminal.outcome !== "found") throw new Error("missing-epos-terminal");
    expect(terminal.manifest.units.map((unit) => unit.safeErrorCode).sort()).toEqual([
      ...Array<string>(6).fill("not-attempted"),
      "not-configured",
    ]);
    expect(terminal.manifest.artifacts).toHaveLength(0);
  }
});

test("the failed login terminal has no artifact and no credentials", async () => {
  const result = await createHandler({
    launch: async () => {
      throw new EposFailure("verification-required");
    },
  }).alarmCollection(env);
  expect(result.status).toBe("failed");
  const terminal = await readTerminal(env.DATA, "epos", result.runIds[0]!);
  if (terminal.outcome !== "found") throw new Error("missing-epos-terminal");
  expect(terminal.manifest.providerOutcome).toBe("failed");
  expect(terminal.manifest.units.every((row) => row.coverageStatus === "unknown")).toBe(true);
  expect(terminal.manifest.artifacts).toHaveLength(0);
  expect(JSON.stringify(terminal)).not.toContain("syntheticpassword");
});

test("a write failure yields no reference to an unwritten terminal", async () => {
  const result = await createHandler({
    launch: async () => setup(),
    persist: async () => {
      throw new Error("private");
    },
  }).alarmCollection(env);
  expect(result).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
});
