import { env as bindings } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import {
  readTerminal,
  usageCheckAnswers,
  verifyReferencedObjects,
} from "../../../packages/collection/src/index";
import { traceText } from "../../../packages/collector-diagnostics/test/trace-text";
import { westerFixture } from "../../../packages/parsers/test/wester-fixture";
import type { openSession } from "../src/browser";
import { WesterFailure } from "../src/collection";
import worker, { alarmCollection } from "../src/worker";

/** The token binding has no local form here; the vault of vitest.config.ts accepts this one. */
const identity = (token: string): OidcTokenBinding => ({ getToken: async () => token });
const env: Env = { ...bindings, IDENTITY: identity("synthetic-token") };

const launched = async () => ({
  signIn: async () => {},
  read: async (): Promise<unknown> => westerFixture(),
  readMonth: async (month: string): Promise<unknown> => [
    [month.replace("-", "/") + "/01", "架空鉄道", "架空のポイント利用", "-300 P", "架空の店"],
  ],
  close: async () => {},
});
const ask = {
  origin: "https://auth.westjr.co.jp",
  request: { challenge: "c3ludGhldGlj", rpId: "auth.westjr.co.jp", allowCredentials: [] },
};
/** A session whose sign-in asks the vault for the signature, as the page does. */
const signing =
  (answers: unknown[]) =>
  async (...[, { sign, beforeLogin }]: Parameters<typeof openSession>) => ({
    ...(await launched()),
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

test("stores the balance and the recent months, and logs no value", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, false, { launch: signing([]) });
    expect(result).toMatchObject({ status: "completed", failureCode: null });
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({
      source: "wester-points",
      producer: "collector-wester-points",
      providerOutcome: "success",
    });
    expect(manifest.artifacts).toHaveLength(4);
    expect(usageCheckAnswers(manifest)).toEqual([
      { check: "limited-points", scope: "", result: "unused" },
    ]);
    await verifyReferencedObjects(env.DATA, manifest);
    // Run and trace ids are random hexadecimal, so they can hold any short amount by chance.
    const printed = traceText([JSON.stringify(logs.mock.calls)]).replaceAll(manifest.runId, "");
    expect(printed).toContain("historyCount");
    expect(printed).not.toMatch(/c3ludGhldGlj|dXNlcg|1200|480|2096|架空|300 P/u);
  } finally {
    logs.mockRestore();
  }
});

test("a first limited point fails the balance under its own code", async () => {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await alarmCollection(env, false, {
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
    // The months are stored, and the job still counts as failed.
    expect(result.status).toBe("failed");
    const manifest = await terminalOf(result);
    expect(manifest).toMatchObject({ providerOutcome: "partial", safeErrorCode: "limited-points" });
    expect(manifest.artifacts).toHaveLength(3);
    expect(manifest.reports.map((row) => row.safeErrorCode)).toContain("browser-close-failed");
    expect(usageCheckAnswers(manifest)).toEqual([
      { check: "limited-points", scope: "", result: "in_use" },
    ]);
    expect(JSON.stringify(logs.mock.calls)).toContain("limited-points");
  } finally {
    logs.mockRestore();
  }
});

test("signs in with the signature that the vault gives for the sign-in page", async () => {
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const answers: unknown[] = [];
  try {
    const result = await alarmCollection(env, false, { launch: signing(answers) });
    expect(result.status).toBe("completed");
    expect(answers).toEqual([
      {
        credentialId: "aWQ",
        clientDataJSON: "c3ludGhldGlj",
        authenticatorData: "ZGF0YQ",
        signature: "c2ln",
        userHandle: "dXNlcg",
      },
    ]);
    expect(recorded(warnings)).toEqual([["wester", "wester-web"]]);
  } finally {
    warnings.mockRestore();
  }
});

test("a signature that is not given leaves a failed run with the vault's reason", async () => {
  const answers: unknown[] = [];
  const result = await alarmCollection({ ...env, IDENTITY: identity("another-token") }, false, {
    launch: signing(answers),
  });
  expect(result.status).toBe("failed");
  expect(answers).toEqual([]);
  const manifest = await terminalOf(result);
  expect(manifest.safeErrorCode).toBe("login-refused");
  expect(usageCheckAnswers(manifest)).toEqual([
    { check: "limited-points", scope: "", result: "unreadable" },
  ]);
});

test("a month that could not be read leaves the job completed", async () => {
  const result = await alarmCollection(env, false, {
    launch: async () => ({
      ...(await launched()),
      readMonth: async () => {
        throw new WesterFailure("history-paged");
      },
    }),
  });
  expect(result.status).toBe("completed");
  expect(await terminalOf(result)).toMatchObject({
    providerOutcome: "partial",
    safeErrorCode: "history-paged",
  });
});

test("a requested run asks for every month the history offers", async () => {
  const months: string[] = [];
  const result = await alarmCollection(env, true, {
    launch: async () => ({
      ...(await launched()),
      readMonth: async (month: string) => {
        months.push(month);
        return [];
      },
    }),
  });
  expect(result.status).toBe("completed");
  expect(new Set(months).size).toBe(13);
  expect((await terminalOf(result)).artifacts).toHaveLength(14);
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
