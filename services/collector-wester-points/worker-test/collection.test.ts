import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import {
  readTerminal,
  usageCheckAnswers,
  verifyReferencedObjects,
} from "../../../packages/collection/src/index";
import { westerFixture } from "../../../packages/parsers/test/wester-fixture";
import { WesterFailure } from "../src/collection";
import worker, { alarmCollection } from "../src/worker";

const launched = async () => ({
  signIn: async () => {},
  read: async (): Promise<unknown> => westerFixture(),
  close: async () => {},
});
async function terminalOf(result: { runIds: string[] }) {
  const terminal = await readTerminal(env.DATA, "wester-points", result.runIds[0]!);
  if (terminal.outcome !== "found") throw new Error("missing-wester-terminal");
  return terminal.manifest;
}

test("the health response carries no binding or credential", async () => {
  const get = (query = "") => worker.fetch(new Request("https://worker.test/health" + query), env);
  expect(await (await get()).json()).toEqual({
    ok: true,
    source: "wester-points",
    schemaVersion: "wester-points-collector-v1",
    releaseSha: "0".repeat(40),
  });
  expect((await get("?collect=true")).status).toBe(404);
});

test("stores one verifiable balance and logs no value", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, "", 0, { launch: launched });
    expect(result).toMatchObject({ status: "completed", failureCode: null });
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({
      source: "wester-points",
      producer: "collector-wester-points",
      providerOutcome: "success",
    });
    expect(manifest.artifacts).toHaveLength(1);
    expect(usageCheckAnswers(manifest)).toEqual([
      { check: "limited-points", scope: "", result: "unused" },
    ]);
    await verifyReferencedObjects(env.DATA, manifest);
    // The run id is random hexadecimal, so it can hold any short amount by chance.
    expect(JSON.stringify(logs.mock.calls).replaceAll(manifest.runId, "")).not.toMatch(
      /900000000001|syntheticpassword|1200|480|2096/u,
    );
  } finally {
    logs.mockRestore();
  }
});

test("a first limited point fails the run under its own code", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, "", 0, {
      launch: async () => ({
        ...(await launched()),
        read: async () => {
          throw new WesterFailure("limited-points");
        },
        close: async () => {
          throw new Error("synthetic");
        },
      }),
    });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({ providerOutcome: "failed", safeErrorCode: "limited-points" });
    expect(manifest.artifacts).toHaveLength(0);
    expect(manifest.reports.map((row) => row.safeErrorCode)).toContain("browser-close-failed");
    expect(usageCheckAnswers(manifest)).toEqual([
      { check: "limited-points", scope: "", result: "in_use" },
    ]);
    expect(JSON.stringify(logs.mock.calls)).toContain("limited-points");
  } finally {
    logs.mockRestore();
  }
});

test("an unconfigured Worker starts no browser", async () => {
  const launch = vi.fn(launched);
  for (const key of ["WESTER_ID", "WESTER_PASSWORD"]) {
    const result = await alarmCollection({ ...env, [key]: "" }, "", 0, { launch });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf(result);
    expect(manifest.safeErrorCode).toBe("not-configured");
    expect(usageCheckAnswers(manifest)).toEqual([
      { check: "limited-points", scope: "", result: "unreadable" },
    ]);
  }
  expect(launch).not.toHaveBeenCalled();
});

test("a write failure yields no reference to an unwritten terminal", async () => {
  const result = await alarmCollection(env, "", 0, {
    launch: launched,
    persist: async () => {
      throw new Error("private");
    },
  });
  expect(result).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
});
