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
/** Two jobs, one for each login of the vault in vitest.config.ts. */
const FIRST = "0 1 * * *";
const SECOND = "0 2 * * *";
const hash = (alias: string) => sha256Hex(new TextEncoder().encode(alias));
const cards = {
  [FIRST]: await hash("card-syntheticfixture"),
  [SECOND]: await hash("card-syntheticseconds"),
};

const launched = async (): Promise<MemberSession> => ({
  signIn: async () => {},
  overview: async () => ({ view: overviewView(), revolving: "in_use" }),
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
  unconfirmed: async (month): Promise<MonthPage> => ({
    state: "bill",
    view: monthView(month, "unconfirmed"),
    total: "2400",
    otherMethods: "unused",
  }),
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
  [false, 4],
  [true, 5],
])("with every month %s it stores %d verifiable captures and logs no value", async (every, n) => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, FIRST, 0, every, { cards, launch: launched });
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
    // The run's own line counts every stored month.
    const line = logs.mock.calls.map(([text]) => String(text)).at(-1)!;
    expect(JSON.parse(line)).toMatchObject({ status: "success", artifactCount: n, errors: [] });
    expect(log).not.toMatch(/card-synthetic|syntheticuser|syntheticpass|7391|2400|2096/u);
  } finally {
    logs.mockRestore();
  }
});

test("an unconfirmed month that is refused shows in the run's own line", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const refused = async () => {
      throw new MufgCardFailure("inquiry-unsupported");
    };
    await alarmCollection(env, FIRST, 0, false, {
      cards,
      launch: async () => ({ ...(await launched()), unconfirmed: refused }),
    });
    expect(JSON.parse(String(logs.mock.calls.at(-1)![0]))).toMatchObject({
      status: "partial",
      artifactCount: 3,
      errors: ["inquiry-unsupported"],
      checks: { unread: "in_use" },
    });
  } finally {
    logs.mockRestore();
  }
});

test.each([
  [FIRST, "syntheticuserone", "card-syntheticfixture"],
  [SECOND, "syntheticusertwo", "card-syntheticseconds"],
])("the job %s signs in to one login only", async (cron, userId, card) => {
  const seen: string[] = [];
  const signIn = vi.fn(async () => {});
  const run = async () =>
    alarmCollection(env, cron, 0, false, {
      cards,
      launch: async (_browser, connection) => {
        seen.push(connection.userId);
        return { ...(await launched()), signIn };
      },
    });
  const manifest = await terminalOf(await run());
  expect(manifest.providerOutcome).toBe("success");
  expect(manifest.units.map((unit) => unit.unitKey.split(":")[1])).toEqual(Array(4).fill(card));
  // A refused sign-in fails this job and tries no other login.
  signIn.mockRejectedValueOnce(new MufgCardFailure("login-rejected"));
  const refused = await run();
  expect(refused).toMatchObject({ status: "failed", failureCode: "collection_failed" });
  expect(seen).toEqual([userId, userId]);
  const failed = await terminalOf(refused);
  expect(failed.units).toEqual([
    expect.objectContaining({ unitKey: "overview:" + card, safeErrorCode: "login-rejected" }),
  ]);
  // The run id is random hexadecimal, so it can hold any short number by chance.
  expect(JSON.stringify(failed).replaceAll(failed.runId, "")).not.toMatch(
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
    // The job's own login is gone.
    [
      {
        LOGIN: vault([{ ...usable, fields: { ...usable.fields, card: "card-syntheticseconds" } }]),
      },
      "configuration-invalid",
    ],
    // No job reads the second login.
    [
      {
        LOGIN: vault([
          usable,
          {
            ...usable,
            username: "other",
            fields: { card: "card-syntheticunknown", phoneLast4: "7391" },
          },
        ]),
      },
      "login-unassigned",
    ],
  ] as const) {
    const result = await alarmCollection({ ...env, ...changed }, FIRST, 0, false, {
      cards,
      launch,
    });
    expect(result.status).toBe("failed");
    const manifest = await terminalOf(result);
    expect(manifest.units).toEqual([
      expect.objectContaining({ unitKey: "connections", safeErrorCode: reason }),
    ]);
  }
  expect(launch).not.toHaveBeenCalled();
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
    const result = await alarmCollection({ ...env, IDENTITY: slow }, FIRST, 0, false, {
      cards,
      launch,
    });
    expect(launch).not.toHaveBeenCalled();
    const manifest = await terminalOf(result);
    expect(manifest.units.map((unit) => unit.safeErrorCode)).toEqual(["run-deadline"]);
  } finally {
    vi.useRealTimers();
  }
});

test("a write failure yields no reference to an unwritten terminal", async () => {
  const result = await alarmCollection(env, FIRST, 0, false, {
    cards,
    launch: launched,
    persist: async () => {
      throw new Error("private");
    },
  });
  expect(result).toEqual({ status: "failed", runIds: [], failureCode: "collection_failed" });
});
