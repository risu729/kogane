import { env as bindings } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import {
  readTerminal,
  sha256Hex,
  verifyReferencedObjects,
} from "../../../packages/collection/src/index";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { MufgCardFailure, type MemberSession, type MonthPage } from "../src/collection";
import worker, { alarmCollection } from "../src/worker";
import { monthView, overviewView } from "../test/markup";

/** The token binding has no local form here; the vault of vitest.config.ts accepts this one. */
const identity = (token: string): OidcTokenBinding => ({ getToken: async () => token });
const env: Env = { ...bindings, IDENTITY: identity("synthetic-token") };

const launched = async (): Promise<MemberSession> => ({
  signIn: async () => {},
  overview: async () => ({ view: overviewView(), revolving: "unused" }),
  months: async () => ({
    unconfirmed: ["2096-03"],
    confirmed: ["2096-02", "2096-01", "2095-12"],
  }),
  confirmed: async (month): Promise<MonthPage> => ({
    state: "bill",
    view: monthView(month),
    total: "2400",
    otherMethods: "unused",
  }),
  unconfirmed: async () => "in_use",
  describe: async () => {},
  close: async () => {},
});
async function terminalOf(result: { runIds: string[] }) {
  const terminal = await readTerminal(env.DATA, "mufg-card", result.runIds[0]!);
  if (terminal.outcome !== "found") throw new Error("missing-mufg-card-terminal");
  return terminal.manifest;
}

test("the health response carries no binding or credential", async () => {
  const get = (query = "") => worker.fetch(new Request("https://worker.test/health" + query), env);
  expect(await (await get()).json()).toEqual({
    ok: true,
    source: "mufg-card",
    schemaVersion: "mufg-card-collector-v1",
    releaseSha: "0".repeat(40),
  });
  expect((await get("?collect=true")).status).toBe(404);
});

test.each([
  [false, 6],
  [true, 8],
])("with every month %s it stores %d verifiable captures and logs no value", async (every, n) => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, "", 0, every, { launch: launched });
    expect(result).toMatchObject({ status: "completed", failureCode: null });
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({
      source: "mufg-card",
      producer: "collector-mufg-card",
      providerOutcome: "success",
    });
    expect(manifest.artifacts).toHaveLength(n);
    await verifyReferencedObjects(env.DATA, manifest);
    // The run id is random hexadecimal, so it can hold any short amount by chance.
    const log = traceText([JSON.stringify(logs.mock.calls)]).replaceAll(manifest.runId, "");
    expect(log).toContain("in_use");
    expect(log).not.toMatch(/card-synthetic|syntheticuser|syntheticpass|7391|2400|2096/u);
  } finally {
    logs.mockRestore();
  }
});

test("each login gets a session of its own, and a rejected one leaves the other", async () => {
  const seen: string[] = [];
  const result = await alarmCollection(env, "", 0, false, {
    launch: async (_browser, connection) => {
      seen.push(connection.userId);
      return {
        ...(await launched()),
        signIn: async () => {
          if (seen.length === 1) throw new MufgCardFailure("login-rejected");
        },
      };
    },
  });
  expect(seen).toEqual(["syntheticuserone", "syntheticusertwo"]);
  expect(result.status).toBe("completed");
  const manifest = await terminalOf(result);
  expect(manifest.providerOutcome).toBe("partial");
  expect(
    manifest.units.flatMap((unit) =>
      unit.safeErrorCode ? [[unit.unitKey, unit.safeErrorCode]] : [],
    ),
  ).toEqual([["overview:card-syntheticfixture", "login-rejected"]]);
  // The run id is random hexadecimal, so it can hold any short number by chance.
  expect(JSON.stringify(manifest).replaceAll(manifest.runId, "")).not.toMatch(
    /syntheticuser|syntheticpass|7391/u,
  );
});

/** A vault that answers with these logins. */
const vault = (logins: unknown) =>
  ({ login: async () => ({ status: "ok", logins }) }) as unknown as Env["LOGIN"];

test("a login that is not given or not usable starts no browser", async () => {
  const launch = vi.fn(launched);
  const usable = {
    username: "syntheticuserone",
    password: "syntheticpassone",
    fields: { card: "card-syntheticfixture", phoneLast4: "7391" },
  };
  for (const [changed, reason] of [
    [{ IDENTITY: identity("another-token") }, "login-refused"],
    [
      { LOGIN: vault([usable, { ...usable, username: "other", fields: {} }]) },
      "configuration-invalid",
    ],
  ] as const) {
    const result = await alarmCollection({ ...env, ...changed }, "", 0, false, { launch });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf(result);
    expect(manifest.units).toEqual([
      expect.objectContaining({ unitKey: "connections", safeErrorCode: reason }),
    ]);
  }
  expect(launch).not.toHaveBeenCalled();
});

test.each([
  ["card-syntheticfixture", "syntheticusertwo"],
  ["card-syntheticseconds", "syntheticuserone"],
])("no run signs in to the card on hold, %s", async (card, read) => {
  const HELD_CARD = await sha256Hex(new TextEncoder().encode(card));
  for (const everyMonth of [false, true]) {
    const seen: string[] = [];
    const result = await alarmCollection({ ...env, HELD_CARD }, "", 0, everyMonth, {
      launch: async (_browser, connection) => {
        seen.push(connection.userId);
        return launched();
      },
    });
    expect(seen).toEqual([read]);
    expect(result.status).toBe("completed");
    const manifest = await terminalOf(result);
    expect(manifest.providerOutcome).toBe("partial");
    expect(manifest.units.filter((unit) => unit.safeErrorCode)).toEqual([
      expect.objectContaining({ unitKey: "overview:" + card, safeErrorCode: "on-hold" }),
    ]);
  }
});

test("a hold that fits no login starts no browser", async () => {
  const launch = vi.fn(launched);
  const HELD_CARD = await sha256Hex(new TextEncoder().encode("card-syntheticunknown"));
  const manifest = await terminalOf(
    await alarmCollection({ ...env, HELD_CARD }, "", 0, false, { launch }),
  );
  expect(launch).not.toHaveBeenCalled();
  expect(manifest.units).toEqual([
    expect.objectContaining({ unitKey: "connections", safeErrorCode: "configuration-invalid" }),
  ]);
});

test("the wait for the vault counts towards the time limit of the run", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const slow: OidcTokenBinding = {
      getToken: async () => {
        vi.setSystemTime(Date.now() + 9 * 60_000);
        return "synthetic-token";
      },
    };
    const launch = vi.fn(launched);
    const result = await alarmCollection({ ...env, IDENTITY: slow }, "", 0, false, { launch });
    expect(launch).not.toHaveBeenCalled();
    const manifest = await terminalOf(result);
    expect(manifest.units.map((unit) => unit.safeErrorCode)).toEqual([
      "run-deadline",
      "not-attempted",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test("a write failure yields no reference to an unwritten terminal", async () => {
  const result = await alarmCollection(env, "", 0, false, {
    launch: launched,
    persist: async () => {
      throw new Error("private");
    },
  });
  expect(result).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
});
