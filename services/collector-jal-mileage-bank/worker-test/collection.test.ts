import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { jmbFixture } from "../../../packages/parsers/test/jmb-fixture";
import { JmbFailure } from "../src/collection";
import { passkeySecret } from "../test/passkey-fixture";
import worker, { alarmCollection } from "../src/worker";

const launched = async () => ({
  signIn: async () => {},
  read: async (): Promise<unknown> => jmbFixture(),
  close: async () => {},
});
async function terminalOf(result: { runIds: string[] }) {
  const terminal = await readTerminal(env.DATA, "jal-mileage-bank", result.runIds[0]!);
  if (terminal.outcome !== "found") throw new Error("missing-jmb-terminal");
  return terminal.manifest;
}

test("the health response carries no binding or credential", async () => {
  const get = (query = "") => worker.fetch(new Request("https://worker.test/health" + query), env);
  expect(await (await get()).json()).toEqual({
    ok: true,
    source: "jal-mileage-bank",
    schemaVersion: "jal-mileage-bank-collector-v1",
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
      source: "jal-mileage-bank",
      producer: "collector-jal-mileage-bank",
      providerOutcome: "success",
    });
    expect(manifest.artifacts).toHaveLength(1);
    await verifyReferencedObjects(env.DATA, manifest);
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(/900000001|privateKey|1,?200|2096/u);
  } finally {
    logs.mockRestore();
  }
});

test("a sign-in that needs a code fails the run under its own reason", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, "", 0, {
      launch: async () => ({
        ...(await launched()),
        signIn: async () => {
          throw new JmbFailure("verification-required");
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

test("a missing or unusable passkey starts no browser and is not described", async () => {
  const launch = vi.fn(launched);
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    for (const secret of ["", "synthetic-private", passkeySecret({ rpId: "example.invalid" })]) {
      const result = await alarmCollection({ ...env, JMB_PASSKEY_JSON: secret }, "", 0, { launch });
      expect(result.status).toBe("failed");
      expect((await terminalOf(result)).safeErrorCode).toBe("not-configured");
    }
    expect(launch).not.toHaveBeenCalled();
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(/synthetic-private|900000001/u);
  } finally {
    logs.mockRestore();
  }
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
