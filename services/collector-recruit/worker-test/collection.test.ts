import { env as bindings } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import type { openSession } from "../src/browser";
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
      launch: async (...given) => {
        launched.push(given[1]);
        return signing([])(...given);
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
  expect(log).not.toMatch(/1,380|1200|c3ludGhldGlj|dXNlcg/u);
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

const ask = {
  origin: "https://point.recruit.co.jp",
  request: { challenge: "c3ludGhldGlj", rpId: "point.recruit.co.jp", allowCredentials: [] },
};
/** A session whose sign-in asks the vault for the signature, as the page does. */
const signing =
  (answers: unknown[]) =>
  async (...[, source, { sign, beforeLogin }]: Parameters<typeof openSession>) => ({
    ...session(source),
    signIn: async () => {
      answers.push(await sign(ask));
      await beforeLogin();
    },
  });
/** The sign-ins the Worker wanted to record (ADR 0140). Without a database here,
 * each one leaves a warning instead. */
const recorded = (warnings: { mock: { calls: unknown[][] } }) =>
  warnings.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter(({ event }) => event === "provider-login-unrecorded")
    .map(({ source, channel }) => [source, channel]);

test("each page signs in with the signature that the vault gives for the sign-in page", async () => {
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const source of SOURCES) {
    const answers: unknown[] = [];
    expect((await run(source, { launch: signing(answers) })).status).toBe("completed");
    expect(answers).toEqual([
      {
        credentialId: "aWQ",
        clientDataJSON: "c3ludGhldGlj",
        authenticatorData: "ZGF0YQ",
        signature: "c2ln",
        userHandle: "dXNlcg",
      },
    ]);
  }
  expect(recorded(warnings)).toEqual(SOURCES.map((source) => [source, "recruit-id"]));
});

test("a signature that is not given leaves a failed run with the vault's reason", async () => {
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const source of SOURCES) {
    const answers: unknown[] = [];
    const result = await run(
      source,
      { launch: signing(answers) },
      { IDENTITY: identity("another-token") },
    );
    expect(result.status).toBe("failed");
    expect(answers).toEqual([]);
    const manifest = await terminalOf(source, result.runIds[0]);
    expect(manifest.units.map((unit) => unit.safeErrorCode)).toEqual(["login-refused"]);
    expect(manifest.artifacts).toHaveLength(0);
  }
  expect(recorded(warnings)).toEqual([]);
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
