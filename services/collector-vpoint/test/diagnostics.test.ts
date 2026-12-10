import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { logAuthTrace, safeFailure } from "../src/diagnostics";
import { collectVPoint } from "../src/vpoint";

mock.module("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: worker, runCollection } = await import("../src/worker");
const PRIVATE = "test-secret-cookie-phone-email-provider-body";
afterEach(() => mock.restore());

// The closed-code lines only: `collector-trace` lines may carry an
// exception's redacted first line (ADR 0135) and are checked in trace.test.ts.
function captureLogs() {
  const lines: string[] = [];
  for (const level of ["log", "warn", "error"] as const)
    spyOn(console, level).mockImplementation((line) => {
      const text = String(line);
      if (!text.includes('"event":"collector-trace"')) lines.push(text);
    });
  return lines;
}
function fixture(session: object, data: FakeR2Bucket) {
  return Object.assign({} as Env, {
    COLLECTOR_SCHEMA_VERSION: "test",
    VPOINT_SESSION: { idFromName: () => "test-id", get: () => session },
    DATA: data,
  });
}

describe("V Point safe diagnostics", () => {
  test("untrusted exception names, messages, stacks and response details are omitted", () => {
    const error = Object.assign(new Error(PRIVATE), {
      name: PRIVATE,
      status: 500,
      applicationCode: PRIVATE,
    });
    expect(safeFailure(error)).toEqual({
      errorType: "UnknownError",
      failureCode: "operation_failed",
    });
    expect(JSON.stringify(safeFailure(error))).not.toContain(PRIVATE);
  });

  test("a history walk past its stated total is logged with its closed reason", async () => {
    try {
      await collectVPoint({
        sessionCookie: "session=value",
        fetcher: async (input) =>
          Response.json({
            status: { code: "0000" },
            results:
              new URL(String(input)).pathname === "/api/tpoint_history"
                ? { total: 0, history: [{ point: 1 }], graph: {} }
                : {},
          }),
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(safeFailure(error)).toEqual({
        errorType: "VPointProtocolError",
        failureCode: "provider_protocol_failed",
        reasonCode: "rows-exceed-total",
      });
    }
  });

  test("provider HTTP failure retains status and active read stage without response body", async () => {
    const stages: string[] = [];
    try {
      await collectVPoint({
        sessionCookie: `session=${PRIVATE}`,
        onStage: (stage) => stages.push(stage),
        fetcher: async () => new Response(PRIVATE, { status: 503 }),
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(stages).toEqual(["balance-read"]);
      expect(safeFailure(error)).toEqual({
        errorType: "VPointError",
        failureCode: "provider_http_failed",
        httpStatus: 503,
      });
      expect(JSON.stringify(safeFailure(error))).not.toContain(PRIVATE);
    }
  });

  test("malicious provider application status cannot become a diagnostic", async () => {
    try {
      await collectVPoint({
        sessionCookie: "session=test",
        fetcher: async () => Response.json({ status: { code: PRIVATE } }),
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(safeFailure(error)).toEqual({
        errorType: "VPointApplicationError",
        failureCode: "provider_application_failed",
      });
      expect(String(error)).not.toContain(PRIVATE);
    }
  });

  test("auth trace maps allowlisted steps and discards arbitrary URL and fields", () => {
    const logs = captureLogs();
    logAuthTrace("test-run", { pathname: `/private/${PRIVATE}`, status: 503 });
    logAuthTrace("test-run", { pathname: "/tm/pc/login/STKIp0002042.do", status: 200 });
    expect(JSON.parse(logs[0]!).step).toBe("other");
    expect(JSON.parse(logs[1]!).step).toBe("email-code-request");
    expect(logs.join()).not.toContain(PRIVATE);
  });

  for (const uploadFails of [false, true]) {
    test(`failed collection keeps safe diagnostics; upload failure=${uploadFails}`, async () => {
      const logs = captureLogs();
      const data = new FakeR2Bucket({
        beforePut: () => {
          if (uploadFails) throw new Error(PRIVATE);
        },
      });
      const env = fixture(
        {
          getSession: async () => {
            throw new Error(PRIVATE);
          },
        },
        data,
      );
      const response = await runCollection(env);
      expect(response.manifest.status).not.toBe("success");
      const result = response as {
        terminal: { persisted: boolean; terminalKey: string };
      };
      expect(result.terminal.persisted).toBe(!uploadFails);
      if (!uploadFails) {
        const bytes = data.entries.get(result.terminal.terminalKey)!.bytes;
        expect(JSON.parse(new TextDecoder().decode(bytes)).providerOutcome).toBe("failed");
      } else
        expect([...data.entries.keys()].some((key) => key.endsWith("/terminal.json"))).toBe(false);
      expect(logs.join()).not.toContain(PRIVATE);
    });
  }

  // INV05: a run that did not finish both history walks never learned their
  // totals or page counts, so its outcome and its persisted line leave them
  // out instead of reporting 0. A run that finished reports what it read.
  // The provider is a mocked `fetch`; nothing leaves the test.
  const COUNT_FIELDS = [
    "historyTotal",
    "historyPageCount",
    "vMoneyHistoryTotal",
    "vMoneyHistoryPageCount",
  ] as const;
  for (const failingPath of [
    null,
    "/api/balance_info",
    "/api/tpoint_history",
    "/api/tmoney_history",
  ]) {
    test(`counts are reported only when read; failing read=${failingPath ?? "none"}`, async () => {
      const logs = captureLogs();
      spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
        if (path === failingPath) return new Response(PRIVATE, { status: 503 });
        if (path === "/api/tpoint_history")
          return Response.json({
            status: { code: "0000" },
            results: { total: 1, history: [{ point: 1 }], graph: {} },
          });
        if (path === "/api/tmoney_history")
          return Response.json({ status: { code: "0000" }, results: { total: 0, history: [] } });
        return Response.json({ status: { code: "0000" }, results: {} });
      }) as typeof fetch);
      const env = fixture({ getSession: async () => "session=synthetic" }, new FakeR2Bucket());
      const outcome = await runCollection(env);
      const persisted = logs
        .map((line) => JSON.parse(line))
        .filter((line) => line.event === "vpoint-collection-persisted");
      expect(persisted).toHaveLength(1);
      if (failingPath === null) {
        expect(outcome.manifest.status).toBe("success");
        const counts = {
          historyTotal: 1,
          historyPageCount: 1,
          vMoneyHistoryTotal: 0,
          vMoneyHistoryPageCount: 1,
        };
        expect(outcome.manifest).toMatchObject(counts);
        expect(persisted[0]).toMatchObject(counts);
      } else {
        expect(outcome.manifest.status).toBe("failed");
        expect(persisted[0].status).toBe("failed");
        expect(persisted[0].failureCount).toBe(1);
        for (const field of COUNT_FIELDS) {
          expect(Object.hasOwn(outcome.manifest, field)).toBe(false);
          expect(Object.hasOwn(persisted[0], field)).toBe(false);
        }
      }
      expect(logs.join()).not.toContain(PRIVATE);
    });
  }

  test("counts are absent when there is no session and reauthentication is pending", async () => {
    const logs = captureLogs();
    const fetch = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new Error("unexpected fetch");
    }) as unknown as typeof globalThis.fetch);
    const env = fixture(
      { getSession: async () => null, ensureEmailChallenge: async () => ({ status: "pending" }) },
      new FakeR2Bucket(),
    );
    const outcome = await runCollection(env);
    const persisted = logs
      .map((line) => JSON.parse(line))
      .filter((line) => line.event === "vpoint-collection-persisted");
    expect(fetch).not.toHaveBeenCalled();
    expect(outcome.manifest.status).toBe("failed");
    expect(persisted).toHaveLength(1);
    for (const field of COUNT_FIELDS) {
      expect(Object.hasOwn(outcome.manifest, field)).toBe(false);
      expect(Object.hasOwn(persisted[0], field)).toBe(false);
    }
  });

  test("forwarding failure is logged once with safe message and no email address or body", async () => {
    const logs = captureLogs();
    const env = Object.assign({} as Env, {
      VPOINT_EMAIL_RECIPIENT: "collector@example.invalid",
      VPOINT_PAY_EMAIL_RECIPIENT: "pay@example.invalid",
      VPOINT_EMAIL_FORWARD_TO: `${PRIVATE}@example.invalid`,
    });
    const message = Object.assign({} as ForwardableEmailMessage, {
      to: "other@example.invalid",
      forward: async () => {
        throw new Error(PRIVATE);
      },
    });
    await expect(worker.email(message, env, context())).rejects.toThrow("stage=email-forward");
    const failures = logs
      .map((line) => JSON.parse(line))
      .filter((line) => line.event === "collector-stage-failed");
    expect(failures).toHaveLength(1);
    expect(failures[0].stage).toBe("email-forward");
    expect(logs.join()).not.toContain(PRIVATE);
  });

  test("archives a V Point Pay notification in DATA and still forwards it", async () => {
    const logs = captureLogs();
    const data = new FakeR2Bucket();
    const importerPaths: string[] = [];
    const pending: Promise<unknown>[] = [];
    let forwards = 0;
    const env = Object.assign({} as Env, {
      VPOINT_EMAIL_RECIPIENT: "collector@example.invalid",
      VPOINT_PAY_EMAIL_RECIPIENT: "pay@example.invalid",
      VPOINT_EMAIL_FORWARD_TO: "mailbox@example.invalid",
      DATA: data,
      COLLECTOR_SCHEMA_VERSION: "test",
      RAW_EVIDENCE_IMPORTER: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          importerPaths.push(new URL(request.url).pathname);
          return Response.json({
            source: "v-point-pay-email",
            status: "sealed",
            centralRunId: 1,
            artifactCount: 2,
            sealed: true,
            allObjectsReused: false,
          });
        },
      },
    });
    const raw = new TextEncoder().encode(
      [
        "From: V Point Pay <info@prepaid.smbc-card.com>",
        "To: pay@example.invalid",
        `Subject: =?UTF-8?B?${Buffer.from("【VポイントPay】ご利用のお知らせ").toString("base64")}?=`,
        "Date: Sun, 31 Aug 2026 12:00:00 +0900",
        "Message-ID: <synthetic@example.invalid>",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: 8bit",
        "",
        "◇利用金額：1円",
      ].join("\r\n"),
    );
    const message = Object.assign({} as ForwardableEmailMessage, {
      from: "info@prepaid.smbc-card.com",
      to: "pay@example.invalid",
      raw: new Blob([raw]).stream(),
      forward: async () => {
        forwards += 1;
      },
    });
    const ctx = {
      waitUntil(value: Promise<unknown>) {
        pending.push(value);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    await worker.email(message, env, ctx);
    await Promise.all(pending);
    expect(data.putKeys.filter((key) => key.startsWith("objects/"))).toHaveLength(2);
    expect(data.putKeys.at(-1)).toEndWith("/terminal.json");
    expect(importerPaths).toEqual([]);
    expect(forwards).toBe(1);
    expect(logs.join()).not.toContain("raw/v-point-pay-email/");
  });
});

describe("logging cannot change collector behavior", () => {
  test("throwing and non-string error properties degrade to safe classification", () => {
    for (const field of ["name", "status", "reasonCode", "applicationCode"]) {
      const error = new Error(PRIVATE);
      Object.defineProperty(error, field, {
        get() {
          throw new Error(PRIVATE);
        },
      });
      expect(safeFailure(error)).toEqual({
        errorType: "UnknownError",
        failureCode: "operation_failed",
      });
    }
    expect(safeFailure(Object.assign(new Error(PRIVATE), { name: null }))).toEqual({
      errorType: "UnknownError",
      failureCode: "operation_failed",
    });
  });

  test("throwing console does not skip email forwarding", async () => {
    let forwards = 0;
    spyOn(console, "log").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    spyOn(console, "error").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    spyOn(console, "warn").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    const env = Object.assign({} as Env, {
      VPOINT_EMAIL_RECIPIENT: "collector@example.invalid",
      VPOINT_PAY_EMAIL_RECIPIENT: "pay@example.invalid",
      VPOINT_EMAIL_FORWARD_TO: "mailbox@example.invalid",
    });
    const message = Object.assign({} as ForwardableEmailMessage, {
      to: "other@example.invalid",
      forward: async () => {
        forwards++;
      },
    });
    await expect(worker.email(message, env, context())).resolves.toBeUndefined();
    expect(forwards).toBe(1);
  });
});

function context(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}
