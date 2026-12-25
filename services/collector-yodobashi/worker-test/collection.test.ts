import { env as bindings } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { yodobashiFixture } from "../../../packages/parsers/test/yodobashi-fixture";
import { type MemberSession, YodobashiFailure } from "../src/collection";
import { createHandler } from "../src/worker";

/** The token binding has no local form here; the vault of vitest.config.ts accepts this one. */
const identity = (token: string): OidcTokenBinding => ({ getToken: async () => token });
const env: Env = { ...bindings, IDENTITY: identity("synthetic-token") };

function member(overrides: Partial<MemberSession> = {}): MemberSession {
  return {
    signIn: async () => {},
    readBalance: async () => yodobashiFixture(),
    readHistory: async () => "empty",
    close: async () => {},
    ...overrides,
  };
}

async function stored(runId: string | undefined) {
  const terminal = await readTerminal(env.DATA, "yodobashi", runId!);
  if (terminal.outcome !== "found") throw new Error("missing-yodobashi-terminal");
  return terminal.manifest;
}

test("the health response carries no binding or credential", async () => {
  const response = await createHandler().fetch(new Request("https://worker.test/health"), env);
  expect(await response.json()).toEqual({
    ok: true,
    source: "yodobashi",
    schemaVersion: "yodobashi-collector-v1",
    releaseSha: "0".repeat(40),
  });
  expect(
    (await createHandler().fetch(new Request("https://worker.test/health?collect=true"), env))
      .status,
  ).toBe(404);
});

test("stores one balance and logs the history state without any value", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await createHandler({
      launch: async () => member({ readHistory: async () => "activity" }),
    }).alarmCollection(env);
    expect(result.status).toBe("completed");
    const manifest = await stored(result.runIds[0]);
    expect(manifest).toMatchObject({ providerOutcome: "success", source: "yodobashi" });
    expect(manifest.artifacts).toHaveLength(1);
    await verifyReferencedObjects(env.DATA, manifest);
    // Run and trace ids are random hexadecimal, so they can hold any short amount by chance.
    const printed = traceText([JSON.stringify(logs.mock.calls)]).replaceAll(manifest.runId, "");
    expect(printed).toContain('\\"history\\":\\"activity\\"');
    expect(printed).not.toMatch(/1200|2096年|synthetic@|syntheticpassword/u);
  } finally {
    logs.mockRestore();
  }
});

test("signs in with the login that the vault gives for the sign-in page", async () => {
  const launch = vi.fn(async () => member());
  const result = await createHandler({ launch }).alarmCollection(env);
  expect(result.status).toBe("completed");
  expect(launch).toHaveBeenCalledOnce();
  expect(launch.mock.calls[0]).toMatchObject([
    env.BROWSER,
    { memberId: "synthetic@example.invalid", password: "syntheticpassword" },
    {},
  ]);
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
    const signIn = vi.fn(async () => {});
    const result = await createHandler({ launch: async () => member({ signIn }) }).alarmCollection({
      ...env,
      IDENTITY: slow,
    });
    expect(result.status).toBe("completed");
    expect(signIn).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test("a login that is not given starts no browser and leaves a failed run", async () => {
  const launch = vi.fn(async () => member());
  const result = await createHandler({ launch }).alarmCollection({
    ...env,
    IDENTITY: identity("another-token"),
  });
  expect(result).toMatchObject({ status: "failed", failureCode: "collection_failed" });
  expect(launch).not.toHaveBeenCalled();
  const manifest = await stored(result.runIds[0]);
  expect(manifest.units.map((unit) => unit.safeErrorCode)).toEqual(["login-refused"]);
  expect(manifest.artifacts).toHaveLength(0);
});

test("a challenge leaves a failed terminal without artifacts", async () => {
  const result = await createHandler({
    launch: async () =>
      member({
        signIn: async () => {
          throw new YodobashiFailure("verification-required");
        },
      }),
  }).alarmCollection(env);
  expect(result).toMatchObject({ status: "failed", failureCode: "collection_failed" });
  const manifest = await stored(result.runIds[0]);
  expect(manifest.providerOutcome).toBe("failed");
  expect(manifest.artifacts).toHaveLength(0);
});

test("a write failure yields no reference to an unwritten terminal", async () => {
  const result = await createHandler({
    launch: async () => member(),
    persist: async () => {
      throw new Error("private");
    },
  }).alarmCollection(env);
  expect(result).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
});
