import { env as bindings } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { RecruitFailure } from "../src/collection";
import { INQUIRIES, type Source } from "../src/inquiry";
import worker, { alarmCollection } from "../src/worker";
import { sample } from "../test/markup";

/** The token binding has no local form here; the vault of vitest.config.ts accepts this one. */
const identity = (token: string): OidcTokenBinding => ({ getToken: async () => token });
const env: Env = { ...bindings, IDENTITY: identity("synthetic-token") };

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
    // Run and trace ids are random hexadecimal, so they can hold any short amount by chance.
    log += traceText([JSON.stringify(logs.mock.calls)]).replaceAll(manifest.runId, "");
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

test("each page signs in with the login that the vault gives for the sign-in page", async () => {
  for (const source of SOURCES) {
    const launch = vi.fn(async () => session(source));
    expect((await run(source, { launch })).status).toBe("completed");
    expect(launch).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0]).toMatchObject([
      env.BROWSER,
      source,
      { email: "synthetic@example.invalid", password: "syntheticpassword" },
      {},
    ]);
  }
});

test("the time spent on reading the login is not taken from the collection", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const slow: OidcTokenBinding = {
      getToken: async () => {
        vi.setSystemTime(Date.now() + 170_000);
        return "synthetic-token";
      },
    };
    const launch = async () => session("ponta");
    expect((await run("ponta", { launch }, { IDENTITY: slow })).status).toBe("completed");
  } finally {
    vi.useRealTimers();
  }
});

test("a login that is not given starts no browser and leaves a failed run", async () => {
  for (const source of SOURCES) {
    const launch = vi.fn(async () => session(source));
    const result = await run(source, { launch }, { IDENTITY: identity("another-token") });
    expect(result.status).toBe("failed");
    expect(launch).not.toHaveBeenCalled();
    const manifest = await terminalOf(source, result.runIds[0]);
    expect(manifest.units.map((unit) => unit.safeErrorCode)).toEqual(["login-refused"]);
    expect(manifest.artifacts).toHaveLength(0);
  }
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
