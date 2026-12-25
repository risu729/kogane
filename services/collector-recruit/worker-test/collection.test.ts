import { env } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { RecruitFailure } from "../src/collection";
import { INQUIRIES, type Source } from "../src/inquiry";
import worker, { alarmCollection } from "../src/worker";
import { sample } from "../test/markup";

const SOURCES = ["recruit-point", "ponta"] as const;
const session = (source: Source) => ({
  signIn: async () => {},
  read: async (): Promise<unknown> => sample(source),
  close: async () => {},
});
const run = (source: Source, overrides: Parameters<typeof alarmCollection>[3], vars = {}) =>
  alarmCollection({ ...env, ...vars }, INQUIRIES[source].cron, 0, overrides);
async function terminalOf(source: Source, runId: string | undefined) {
  const terminal = await readTerminal(env.DATA, source, runId!);
  if (terminal.outcome !== "found") throw new Error("missing-recruit-terminal");
  return terminal.manifest;
}
afterEach(() => vi.restoreAllMocks());

test("the health response carries no binding or credential", async () => {
  const get = (path: string) =>
    worker.fetch(new Request("https://worker.test" + path) as never, env);
  expect(await (await get("/health")).json()).toEqual({
    ok: true,
    source: "recruit",
    schemaVersion: "recruit-collector-v1",
    releaseSha: "0".repeat(40),
  });
  expect((await get("/health?collect=true")).status).toBe(404);
});

test("each trigger stores its own source's page and logs no value", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  let log = "";
  for (const source of SOURCES) {
    logs.mockClear();
    const launched: Source[] = [];
    const result = await run(source, {
      launch: async (_binding, asked) => {
        launched.push(asked);
        return session(asked);
      },
    });
    expect(launched).toEqual([source]);
    expect(result.status).toBe("completed");
    expect(result.runIds).toHaveLength(1);
    const manifest = await terminalOf(source, result.runIds[0]);
    expect(manifest).toMatchObject({
      source,
      producer: "collector-" + source,
      providerOutcome: "success",
    });
    expect(manifest.artifacts).toHaveLength(1);
    await verifyReferencedObjects(env.DATA, manifest);
    // The run id is random hexadecimal, so it can hold any short amount by chance.
    log += JSON.stringify(logs.mock.calls).replaceAll(manifest.runId, "");
  }
  expect(log).not.toMatch(/1,380|1200|synthetic@example|syntheticpassword/u);
});

test("a trigger that names no connection starts nothing", async () => {
  const launch = vi.fn(async () => session("ponta"));
  expect(await alarmCollection(env, "0 0 * * *", 0, { launch })).toEqual({
    status: "failed",
    runIds: [],
    failureCode: "invalid_schedule",
  });
  expect(launch).not.toHaveBeenCalled();
});

test("an unconfigured Worker cannot start a browser or attempt a login", async () => {
  const launch = vi.fn(async () => session("ponta"));
  for (const key of ["RECRUIT_EMAIL", "RECRUIT_PASSWORD"]) {
    const result = await run("ponta", { launch }, { [key]: "" });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf("ponta", result.runIds[0]);
    expect(manifest.units).toMatchObject([{ unitKey: "balance", safeErrorCode: "not-configured" }]);
    expect(manifest.artifacts).toHaveLength(0);
  }
  expect(launch).not.toHaveBeenCalled();
});

test("a stopped login and an unlisted balance keep their reasons and no artifact", async () => {
  for (const [value, reason] of [
    [new RecruitFailure("verification-required"), "verification-required"],
    ["unlisted", "unlisted-balance"],
  ] as const) {
    const result = await run("recruit-point", {
      launch: async () => ({
        ...session("recruit-point"),
        signIn: async () => {
          if (value instanceof Error) throw value;
        },
        read: async () => value,
      }),
    });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf("recruit-point", result.runIds[0]);
    expect(manifest).toMatchObject({ providerOutcome: "failed", safeErrorCode: reason });
    expect(manifest.artifacts).toHaveLength(0);
    expect(JSON.stringify(manifest)).not.toMatch(/syntheticpassword|synthetic@example/u);
  }
});

test("a write failure yields no reference to an unwritten terminal", async () => {
  const result = await run("ponta", {
    launch: async () => session("ponta"),
    persist: async () => {
      throw new Error("private");
    },
  });
  expect(result).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
});
