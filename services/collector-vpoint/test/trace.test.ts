import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { leaseLostBy } from "../../../packages/collection/test/fake-container";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

mock.module("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: worker, runCollection } = await import("../src/worker");
afterEach(() => mock.restore());

const RUN_ID = /^[0-9a-f-]{36}$/u;

/** Every `collector-trace` line the code under test writes, parsed. */
function captureTrace() {
  const lines: Array<Record<string, unknown>> = [];
  for (const level of ["log", "warn", "error"] as const)
    spyOn(console, level).mockImplementation((line) => {
      const text = String(line);
      if (text.includes('"event":"collector-trace"')) lines.push(JSON.parse(text));
    });
  return lines;
}

describe("V Point collector-trace lines", () => {
  test("a collection writes each provider request and the failed read, never a cookie value", async () => {
    const lines = captureTrace();
    spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path === "/api/tmoney_history") return new Response("synthetic", { status: 503 });
      if (path === "/api/tpoint_history")
        return Response.json({
          status: { code: "0000" },
          results: { total: 0, history: [], graph: {} },
        });
      return Response.json({ status: { code: "0000" }, results: {} });
    }) as typeof fetch);
    const env = Object.assign({} as Env, {
      COLLECTOR_SCHEMA_VERSION: "test",
      VPOINT_SESSION: {
        idFromName: () => "test-id",
        get: () => ({ getSession: async () => "session=synthetic-cookie-7781; other=abc-xyz" }),
      },
      DATA: new FakeR2Bucket(),
    });
    const outcome = await runCollection(env);
    expect(outcome.manifest.status).toBe("failed");
    expect(outcome.terminal.persisted).toBe(true);
    const http = lines.filter((line) => line.kind === "http");
    expect(http.map((line) => [line.path, line.status])).toEqual([
      ["/api/balance_info", 200],
      ["/api/smfg_point", 200],
      ["/api/tpoint_history", 200],
      ["/api/tmoney_history", 503],
    ]);
    expect(http.at(-1)?.stage).toBe("vmoney-history-read");
    expect(lines.find((line) => line.kind === "op" && line.outcome === "failed")).toMatchObject({
      stage: "vmoney-history-read",
      op: "vmoney-history-read",
      httpStatus: 503,
      message: "V Point /api/tmoney_history failed with HTTP 503",
    });
    expect(lines.every((line) => RUN_ID.test(String(line.runId)))).toBe(true);
    const text = JSON.stringify(lines);
    for (const value of ["synthetic-cookie-7781", "abc-xyz"]) expect(text).not.toContain(value);
  });

  test("a failed mail forward writes its first line with every address masked", async () => {
    const lines = captureTrace();
    const env = Object.assign({} as Env, {
      VPOINT_EMAIL_RECIPIENT: "collector@example.invalid",
      VPOINT_PAY_EMAIL_RECIPIENT: "pay@example.invalid",
      VPOINT_EMAIL_FORWARD_TO: "owner-mailbox@example.invalid",
    });
    const message = Object.assign({} as ForwardableEmailMessage, {
      from: "sender@example.invalid",
      to: "other@example.invalid",
      forward: async () => {
        throw new Error("forward to owner-mailbox@example.invalid refused");
      },
    });
    await expect(worker.email(message, env, {} as unknown as ExecutionContext)).rejects.toThrow(
      "stage=email-forward",
    );
    const failed = lines.filter((line) => line.outcome === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ stage: "email-forward", op: "email-forward" });
    expect(String(failed[0]?.message)).toContain("refused");
    const text = JSON.stringify(lines);
    for (const value of ["owner-mailbox@", "sender@", "other@"]) expect(text).not.toContain(value);
  });

  test("a failure message holding the cookie or member number shows them as <secret>", async () => {
    const lines = captureTrace();
    spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path === "/api/smfg_point")
        throw new TypeError("fetch failed for session=synthetic-cookie-7781 member 482193765");
      return Response.json({ status: { code: "0000" }, results: {} });
    }) as typeof fetch);
    const env = Object.assign({} as Env, {
      COLLECTOR_SCHEMA_VERSION: "test",
      VPOINT_MEMBER_NUMBER: "4821-9376-5",
      VPOINT_SESSION: {
        idFromName: () => "test-id",
        get: () => ({ getSession: async () => "session=synthetic-cookie-7781" }),
      },
      DATA: new FakeR2Bucket(),
    });
    await runCollection(env);
    const failed = lines.filter((line) => line.errorType === "TypeError");
    expect(failed.map((line) => [line.kind, line.path ?? line.op])).toEqual([
      ["http", "/api/smfg_point"],
      ["op", "smfg-read"],
    ]);
    for (const line of failed)
      expect(line.message).toBe("fetch failed for <secret> member <secret>");
    const text = JSON.stringify(lines);
    for (const value of ["synthetic-cookie-7781", "482193765"]) expect(text).not.toContain(value);
  });

  test("a run that loses its lease drops the request under way and sends no other", async () => {
    captureTrace();
    const lease = leaseLostBy();
    const requests: string[] = [];
    spyOn(globalThis, "fetch").mockImplementation(((
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      requests.push(String(input));
      return new Promise((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        lease.beat();
      });
    }) as typeof fetch);
    let challenges = 0;
    const env = Object.assign({} as Env, {
      COLLECTOR_SCHEMA_VERSION: "test",
      SCHEDULE_DB: lease.database,
      VPOINT_SESSION: {
        idFromName: () => "test-id",
        get: () => ({
          getSession: async () => "session=synthetic-cookie-7781",
          ensureEmailChallenge: async () => void (challenges += 1),
        }),
      },
      DATA: new FakeR2Bucket(),
    });
    try {
      await expect(runCollection(env)).rejects.toThrow("collection_lease_lost");
    } finally {
      lease.spy.mockRestore();
    }
    const sent = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests).toHaveLength(sent);
    expect(requests.filter((url) => !url.startsWith("https://"))).toEqual([]);
    expect(challenges).toBe(0);
  });

  test.each([
    ["without a session", "", 0],
    ["whose session was refused", "session=synthetic-cookie-7781", 1],
  ])("a stopped run %s asks for no e-mail code", async (_, cookie, requested) => {
    captureTrace();
    const lease = leaseLostBy();
    let requests = 0;
    spyOn(globalThis, "fetch").mockImplementation((async () => {
      requests += 1;
      return Response.json({ status: { code: "0010" } });
    }) as unknown as typeof fetch);
    const calls: string[] = [];
    const lose = async (call: string) => {
      calls.push(call);
      lease.beat();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const env = Object.assign({} as Env, {
      COLLECTOR_SCHEMA_VERSION: "test",
      SCHEDULE_DB: lease.database,
      VPOINT_SESSION: {
        idFromName: () => "test-id",
        get: () => ({
          getSession: async () => {
            if (cookie === "") await lose("session");
            return cookie;
          },
          invalidateSession: () => lose("invalidate"),
          ensureEmailChallenge: async () => void calls.push("challenge"),
        }),
      },
      DATA: new FakeR2Bucket(),
    });
    try {
      await expect(runCollection(env)).rejects.toThrow("collection_lease_lost");
    } finally {
      lease.spy.mockRestore();
    }
    expect(requests).toBe(requested);
    expect(calls).toEqual([cookie === "" ? "session" : "invalidate"]);
  });

  test("a terminal that was not written is a failed terminal-store line", async () => {
    const lines = captureTrace();
    const env = Object.assign({} as Env, {
      COLLECTOR_SCHEMA_VERSION: "test",
      VPOINT_SESSION: {
        idFromName: () => "test-id",
        get: () => ({
          getSession: async () => {
            throw new Error("synthetic session failure");
          },
        }),
      },
      DATA: new FakeR2Bucket({
        beforePut: () => {
          throw new Error("synthetic storage refusal");
        },
      }),
    });
    const outcome = await runCollection(env);
    expect(outcome.terminal.persisted).toBe(false);
    const failed = lines.filter((line) => line.outcome === "failed");
    expect(failed.map((line) => line.op)).toEqual(["session-load", "terminal-store"]);
    expect(String(failed[1]?.message)).toStartWith("terminal not written: ");
  });
});
