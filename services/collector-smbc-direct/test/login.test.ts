import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { loginBindings, vaultBindings } from "../../../packages/collection/test/login-fixture";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { encryptJson } from "../src/crypto";
import { isResumable } from "../src/progress";
import * as smbc from "../src/smbc";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: DurableObjectState,
      readonly env: Env,
    ) {}
  },
}));
const { SmbcBackfillSession } = await import("../src/session");
const { default: worker } = await import("../src/worker");

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const ACCOUNT = { branchNo: "123", accountNo: "0012345" };
const SAVED = {
  username: ACCOUNT.accountNo,
  password: "synthetic-only",
  fields: { 店番号: ACCOUNT.branchNo },
};
const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

/** A session object with these login bindings, whose bank answers no request. */
function harness(bindings: ReturnType<typeof vaultBindings>) {
  const values = new Map<string, unknown>();
  const lines: string[] = [];
  let reads = 0;
  const asked: Request[] = [];
  for (const method of ["log", "warn", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((line) => void lines.push(String(line)));
    restores.push(() => spy.mockRestore());
  }
  const storage = {
    get: async (name: string) => values.get(name),
    put: async (name: string | Record<string, unknown>, value?: unknown) => {
      for (const [key, item] of Object.entries(typeof name === "string" ? { [name]: value } : name))
        values.set(key, item);
    },
    delete: async (name: string) => values.delete(name),
    deleteAlarm: async () => undefined,
  };
  const env = {
    SESSION_ENCRYPTION_KEY: KEY,
    SMBC_DIRECT_BASE_URL: "https://direct3.smbc.co.jp",
    SMBC_DIRECT_LOGIN_BASE_URL: "https://direct.smbc.co.jp",
    COLLECTOR_SCHEMA_VERSION: "smbc-direct-backfill-worker-poc-v2",
    DATA: new FakeR2Bucket(),
    DEFAULT_BACKFILL_FROM: "2019-01-01",
    LOGIN: {
      login: async (token: string) => {
        reads += 1;
        return bindings.LOGIN.login(token);
      },
    },
    IDENTITY: bindings.IDENTITY,
    TAMIA: {
      fetch: async (input: RequestInfo, init?: RequestInit) => {
        asked.push(new Request(input, init));
        return new Response(null, { status: 503 });
      },
    },
  } as unknown as Env;
  const session = new SmbcBackfillSession({ storage } as unknown as DurableObjectState, env);
  return { session, values, lines, asked, reads: () => reads };
}

test("a sign-in reads the login once and keeps the account number, not the password", async () => {
  const h = harness(loginBindings(SAVED));
  const start = spyOn(smbc, "startLogin").mockImplementation(async (_origins, credentials) => ({
    state: {
      createdAt: "2099-04-01T00:00:00Z",
      expiresAt: "2099-04-01T00:05:00Z",
      appUrl: "smbcdirectapp:///synthetic",
      cookies: [],
      confirmationForm: {},
      confirmationUrl: "https://direct3.smbc.co.jp/synthetic",
      account: { branchNo: credentials.branchNo, accountNo: credentials.accountNo },
    },
    qrSvgDataUrl: "data:,synthetic",
  }));
  const finish = spyOn(smbc, "finishLogin").mockRejectedValue(new smbc.ApprovalNotCompletedError());
  restores.push(
    () => start.mockRestore(),
    () => finish.mockRestore(),
  );
  await h.session.startChallenge();
  expect(start.mock.calls[0]![1]).toEqual({ ...ACCOUNT, password: SAVED.password });
  // The same QR while it is valid, then the check of the approval.
  await h.session.startChallenge();
  await h.session.finishAndStart();
  expect(h.reads()).toBe(1);
  expect(finish.mock.calls[0]![1].account).toEqual(ACCOUNT);
  expect(JSON.stringify(finish.mock.calls[0])).not.toContain(SAVED.password);
  expect(h.lines.join("\n")).toContain('"op":"recludat-login"');
  for (const value of [ACCOUNT.accountNo, SAVED.password, "synthetic-token"])
    expect(h.lines.join("\n")).not.toContain(value);
});

test.each<[string, unknown, string]>([
  ["no saved login", { status: "none" }, "login-none"],
  ["a temporary failure", { status: "unavailable" }, "login-unavailable"],
  [
    "a login without its branch number",
    { status: "ok", logins: [{ ...SAVED, fields: {} }] },
    "login-missing",
  ],
  [
    "a username that is not the account number",
    { status: "ok", logins: [{ ...SAVED, username: "123-0012345" }] },
    "smbc_credentials_invalid",
  ],
])("%s stops the sign-in before the bank is asked", async (_name, answer, code) => {
  const h = harness(vaultBindings(answer));
  await expect(h.session.startChallenge()).rejects.toThrow(code);
  expect(h.reads()).toBe(1);
  expect(h.asked).toEqual([]);
  expect(h.values.size).toBe(0);

  // The screen gets the code.
  const stub = { startChallenge: () => h.session.startChallenge() };
  const response = await worker.fetch(
    new Request("https://worker.test/api/start", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://worker.test",
        "x-kogane-action": "1",
      },
      body: "{}",
    }) as never,
    { BACKFILL_SESSION: { getByName: () => stub } } as unknown as Env,
    {
      access: { getIdentity: async () => ({ email: "synthetic" }) },
    } as unknown as ExecutionContext,
  );
  expect(await response.json()).toEqual({ errorCode: code });
});

test("an approval or a session stored without its account counts as missing", async () => {
  const h = harness(loginBindings(SAVED));
  h.values.set("challenge", await encryptJson({ expiresAt: "2099-04-01T00:00:00Z" }, KEY));
  await expect(h.session.finishAndStart()).rejects.toThrow("challenge_missing");
  // A run that the older version left behind stops, and a new QR resumes it.
  h.values.set("session", await encryptJson({ cookies: [], topPage: {} }, KEY));
  h.values.set("progress", {
    phase: "running",
    from: "2026-08-01",
    to: "2026-09-30",
    startedAt: "2026-10-01T00:00:00.000Z",
    runId: "00000000-0000-4000-8000-000000000009",
    completedChunks: 1,
    totalChunks: 2,
    transactionCount: 0,
    artifactCount: 0,
    retryCount: 0,
  });
  await h.session.alarm();
  const stopped = await h.session.getStatus();
  expect(stopped).toMatchObject({ phase: "failed", completedChunks: 1 });
  expect(isResumable(stopped)).toBeTrue();
  expect(h.asked).toEqual([]);
  expect(h.reads()).toBe(0);
});
