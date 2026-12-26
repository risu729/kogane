import { env as bindings } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { readTerminal, verifyReferencedObjects } from "../../../packages/collection/src/index";
import * as lease from "../../../packages/collection/src/schedule-lease";
import { prestiaBankHtml } from "../../../packages/parsers/test/prestia-bank-fixture";
import {
  parsePrestiaBankBalancePage,
  sanitizePrestiaBankPage,
} from "../../../packages/parsers/src/parsers/prestia-bank-html";
import { createHandler, createCollection } from "../src/worker";
import { persistPrestiaBankRun, prestiaBankRunPlan } from "../src/storage";
import type { PrestiaStatement } from "../src/statements";
import { PrestiaBankError, type PrestiaActivityResult } from "../src/client";
import { renderPrestiaBankActivity } from "../../../packages/parsers/src/parsers/prestia-bank-activity";
/** The token binding has no local form here; the vault of vitest.config.ts accepts this one. */
const identity = (token: string): OidcTokenBinding => ({ getToken: async () => token });
const env: Env = { ...bindings, IDENTITY: identity("synthetic-token") };
const request = (body = "{}", token = "local-test-only") =>
  new Request("https://collector.test/trigger", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });
function collection() {
  const body = sanitizePrestiaBankPage(prestiaBankHtml()),
    parsed = parsePrestiaBankBalancePage(body);
  return {
    body,
    accountCount: parsed.accounts.length,
    foreignCurrencyCount: 3,
    aggregateCount: parsed.aggregates.length,
    monthlyAverageCount: parsed.monthlyAverages.length,
    activity: [] as PrestiaActivityResult[],
    activitySkippedCount: 0,
    statements: [] as PrestiaStatement[],
    statementListedCount: 0,
    statementFullWalk: false,
    statementMessageCodes: [] as string[],
    signoffFailed: false,
  };
}
/** A synthetic PDF: the header the client and the plan require, then filler. */
const pdf = (marker: string) =>
  new TextEncoder().encode(`%PDF-1.4\n% synthetic ${marker}\n%%EOF\n`);
describe("PRESTIA bank Worker shared DATA acquisition", () => {
  it("persists a failed signoff flag while publishing parseable successful balance evidence", async () => {
    const response = await createCollection({
      collect: async () => ({ ...collection(), signoffFailed: true }),
    })(env);
    expect(response.httpStatus).toBe(200);
    expect(response.body).toMatchObject({ status: "success", signoffFailed: true });
    const terminal = await readTerminal(env.DATA, "prestia-bank", response.body.runId!);
    if (terminal.outcome !== "found") throw Error("missing-terminal");
    expect(terminal.manifest.providerOutcome).toBe("success");
    expect(terminal.manifest.coverageStatus).toBe("complete");
    expect(terminal.manifest.units[0]?.coverageStatus).toBe("complete");
    expect(terminal.manifest.reports).toContainEqual({
      reportRef: "logout",
      reportKind: "logout",
      scope: "run",
      outcome: "failed",
      safeErrorCode: "logout_failed",
    });
    expect((await verifyReferencedObjects(env.DATA, terminal.manifest)).outcome).toBe("ok");
    const stored = await env.DATA.get(terminal.manifest.artifacts[0]!.storageRef.key);
    expect(parsePrestiaBankBalancePage(await stored!.text())).toEqual(
      parsePrestiaBankBalancePage(collection().body),
    );
  });
  it("stores each complete account's activity and marks the run partial for a failed one", async () => {
    const body = renderPrestiaBankActivity({
      accountNumber: "24682468",
      currency: "EUR",
      queries: [
        {
          from: "2039/07/28",
          to: "2040/01/23",
          totalRow: 1,
          totalPage: 1,
          rows: [["2040/01/20", "合成入金 / SYNTHETIC", "", "1.25 EUR", "-"]],
        },
      ],
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await createCollection({
        collect: async () => ({
          ...collection(),
          activity: [
            { accountNumber: "24682468", currency: "EUR", body, rowCount: 1 },
            { accountNumber: "13571357", currency: "CHF", errorCode: "activity-paging-mismatch" },
          ],
          activitySkippedCount: 1,
        }),
      })(env);
      expect(response.body).toMatchObject({
        status: "partial",
        artifactCount: 2,
        activityAccountCount: 2,
        activityRowCount: 1,
        activitySkippedCount: 1,
        activityErrors: ["activity-paging-mismatch"],
      });
      expect(JSON.stringify(response.body)).not.toContain("13571357");
      const terminal = await readTerminal(env.DATA, "prestia-bank", response.body.runId!);
      if (terminal.outcome !== "found") throw Error("missing-terminal");
      expect(terminal.manifest.providerOutcome).toBe("partial");
      // The manifest orders units by key.
      expect(terminal.manifest.units.map((unit) => [unit.unitKey, unit.coverageStatus])).toEqual([
        ["balance-summary", "complete"],
        ["deposit-activity:13571357:CHF", "unknown"],
        ["deposit-activity:24682468:EUR", "complete"],
      ]);
      expect((await verifyReferencedObjects(env.DATA, terminal.manifest)).outcome).toBe("ok");
      const stored = terminal.manifest.artifacts.find(
        (artifact) => artifact.artifactKey === "activity/24682468-EUR.html",
      );
      expect(await (await env.DATA.get(stored!.storageRef.key))!.text()).toBe(body);
    } finally {
      log.mockRestore();
    }
  });
  it("keeps each statement PDF byte for byte as its own unit and names a stopped walk", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await createCollection({
        collect: async () => ({
          ...collection(),
          statements: [
            { issueMonth: "2040-01", bytes: pdf("a") },
            { issueMonth: "2039-12", bytes: pdf("b") },
          ],
          statementListedCount: 13,
          statementError: "statement-type-unknown",
          statementMessageCodes: ["ACKSYN01", "none"],
        }),
      })(env);
      expect(response.body).toMatchObject({
        status: "partial",
        artifactCount: 3,
        statementCount: 2,
        statementListedCount: 13,
        statementFullWalk: false,
        statementError: "statement-type-unknown",
      });
      // The log line is the only place that names the refused lists.
      expect(log.mock.calls.flat().map(String).join("\n")).toContain("ACKSYN01");
      const terminal = await readTerminal(env.DATA, "prestia-bank", response.body.runId!);
      if (terminal.outcome !== "found") throw Error("missing-terminal");
      expect(terminal.manifest.providerOutcome).toBe("partial");
      expect(terminal.manifest.safeErrorCode).toBe("statement-incomplete");
      expect(
        terminal.manifest.units.map((unit) => [unit.unitKey, unit.unitKind, unit.coverageStatus]),
      ).toEqual([
        ["balance-summary", "container", "complete"],
        ["statement:2039-12", "document", "complete"],
        ["statement:2040-01", "document", "complete"],
        ["statements", "container", "unknown"],
      ]);
      const stored = terminal.manifest.artifacts.find(
        (artifact) => artifact.artifactKey === "statement/2040-01.pdf",
      );
      expect(stored).toMatchObject({ mediaType: "application/pdf", role: "provider_export" });
      const bytes = new Uint8Array(
        await (await env.DATA.get(stored!.storageRef.key))!.arrayBuffer(),
      );
      expect(bytes).toEqual(pdf("a"));
      // No step: the PDF is the bank's file, unchanged.
      expect(terminal.manifest.transformations.map((step) => step.outputArtifactKey)).toEqual([
        "balance.html",
      ]);
      expect((await verifyReferencedObjects(env.DATA, terminal.manifest)).outcome).toBe("ok");
    } finally {
      log.mockRestore();
    }
  });
  it("refuses a statement that is not a PDF or has an unknown issue month", async () => {
    for (const statement of [
      { issueMonth: "2040-01", bytes: new TextEncoder().encode("<html></html>") },
      { issueMonth: "2040-13", bytes: pdf("c") },
    ])
      await expect(
        prestiaBankRunPlan({
          runId: "run-statement-refused",
          startedAt: "2040-01-23T00:00:00.000Z",
          completedAt: "2040-01-23T00:01:00.000Z",
          version: "test",
          body: collection().body,
          statements: [statement],
        }),
      ).rejects.toThrow("unsafe-collection-artifact");
  });
  it("rejects retired triggers before bank access", async () => {
    const collect = vi.fn(async () => collection()),
      handler = createHandler({ collect });
    expect((await handler.fetch(request("private-invalid", "wrong"), env)).status).toBe(404);
    for (const invalid of [
      "null",
      "[]",
      "not-json",
      '{"password":"private-password"}',
      "x".repeat(1025),
    ])
      expect((await handler.fetch(request(invalid), env)).status).toBe(404);
    expect(collect).not.toHaveBeenCalled();
    const health = await handler.fetch(new Request("https://collector.test/health"), env);
    expect(await health.json()).toMatchObject({
      ok: true,
      source: "prestia-bank",
      releaseSha: "0000000000000000000000000000000000000000",
    });
  });
  it("signs in with the login of the vault", async () => {
    const collect = vi.fn(async (_input: { userId: string; password: string }) => collection());
    await createCollection({ collect })(env);
    expect(collect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: "syntheticuser12", password: "syntheticpassword" }),
      expect.any(Function),
    );
  });
  it("ends the run before the bank when the login cannot be read", async () => {
    const collect = vi.fn(async () => collection());
    const login = { username: "syntheticuser12", password: "syntheticpassword", fields: {} };
    const vault = (logins: unknown) =>
      ({ login: async () => ({ status: "ok", logins }) }) as unknown as Env["LOGIN"];
    for (const [changed, error] of [
      [{ IDENTITY: identity("another-token") }, "login-refused"],
      [{ LOGIN: vault([login, { ...login, username: "other" }]) }, "login-several"],
      [{ LOGIN: vault([{ ...login, password: null }]) }, "login-missing"],
    ] as const) {
      const { httpStatus, body } = await createCollection({ collect })({ ...env, ...changed });
      expect(httpStatus).toBe(502);
      expect(body).toMatchObject({ status: "failed", persistence: "persisted", error });
      const terminal = await readTerminal(env.DATA, "prestia-bank", body.runId!);
      if (terminal.outcome !== "found") throw Error("missing-terminal");
      expect(terminal.manifest).toMatchObject({
        providerOutcome: "failed",
        safeErrorCode: error,
        units: [{ unitKey: "balance-summary", safeErrorCode: error }],
      });
    }
    expect(collect).not.toHaveBeenCalled();
  });
  it("neither signs in nor stores a run when the lease ends during the read", async () => {
    const collect = vi.fn(async () => collection());
    const persist = vi.fn(persistPrestiaBankRun);
    const lost = new AbortController();
    const spy = vi
      .spyOn(lease, "withCollectionLease")
      .mockImplementation((async (
        _env: unknown,
        _source: string,
        run: (signal: AbortSignal) => unknown,
      ) => run(lost.signal)) as typeof lease.withCollectionLease);
    const ending: OidcTokenBinding = {
      getToken: async () => {
        lost.abort(new lease.CollectionLeaseAbort("collection_lease_lost"));
        return "synthetic-token";
      },
    };
    try {
      await expect(
        createCollection({ collect, persist })({ ...env, IDENTITY: ending }),
      ).rejects.toThrow("collection_lease_lost");
    } finally {
      spy.mockRestore();
    }
    expect(collect).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });
  it("asks for every statement only when the caller does", async () => {
    const collect = vi.fn(async (_input: { everyStatement?: boolean }) => collection()),
      handler = createHandler({ collect });
    await handler.alarmCollection(env);
    await handler.alarmCollection(env, true);
    expect(collect.mock.calls.map(([input]) => input.everyStatement)).toEqual([false, true]);
  });
  it("collects once and persists a terminal-last sanitized bank snapshot, not credentials", async () => {
    const collect = vi.fn(async () => collection()),
      handler = createCollection({ collect, persist: persistPrestiaBankRun });
    const response = await handler(env);
    expect(response.httpStatus).toBe(200);
    expect(collect).toHaveBeenCalledTimes(1);
    const result = response.body as {
      runId: string;
      artifactCount: number;
      foreignCurrencyCount: number;
      monthlyAverageCount: number;
    };
    expect(result).toMatchObject({
      artifactCount: 1,
      foreignCurrencyCount: 3,
      monthlyAverageCount: 3,
    });
    const terminal = await readTerminal(env.DATA, "prestia-bank", result.runId);
    if (terminal.outcome !== "found") throw Error("missing-terminal");
    expect(terminal.manifest.providerOutcome).toBe("success");
    expect(terminal.manifest.units[0]).toMatchObject({
      unitKey: "balance-summary",
      artifactCount: 1,
      coverageStatus: "complete",
    });
    expect((await verifyReferencedObjects(env.DATA, terminal.manifest)).outcome).toBe("ok");
    const artifact = await env.DATA.get(terminal.manifest.artifacts[0]!.storageRef.key);
    const stored = await artifact!.text();
    for (const privateValue of [
      "syntheticuser12",
      "syntheticpassword",
      "synthetic-token",
      "synthetic-owner",
      "Set-Cookie",
    ])
      expect(stored + JSON.stringify(terminal.manifest) + JSON.stringify(result)).not.toContain(
        privateValue,
      );
  });
  it("stores a failure-free body only; denied authentication has no artifact and no retry", async () => {
    const collect = vi.fn(async () => {
        throw new PrestiaBankError("login-rejected");
      }),
      handler = createCollection({ collect });
    const response = await handler(env);
    expect(response.httpStatus).toBe(502);
    const result = response.body as { runId: string };
    expect(result).toMatchObject({ status: "failed", artifactCount: 0, error: "login-rejected" });
    const terminal = await readTerminal(env.DATA, "prestia-bank", result.runId);
    if (terminal.outcome !== "found") throw Error("missing-terminal");
    expect(terminal.manifest.providerOutcome).toBe("failed");
    expect(terminal.manifest.artifacts).toHaveLength(0);
    expect(collect).toHaveBeenCalledTimes(1);
  });
  it.each([
    [new PrestiaBankError("login-challenge-required"), "login-challenge-required"],
    [new Error("synthetic-provider-notice private-account-label"), "balance-parse-error"],
  ])(
    "the Processor alarm path logs the run's closed failure code, never provider text (%#)",
    async (thrown, code) => {
      const collect = vi.fn(async () => {
        throw thrown;
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => {}),
        warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const result = await createHandler({ collect }).alarmCollection(env);
        expect(result).toMatchObject({ status: "failed", failureCode: "collection_failed" });
        // collector-trace lines may carry redacted provider text (ADR 0135);
        // the run's result line stays closed-code.
        const lines = log.mock.calls
          .map(([value]) => String(value))
          .filter((line) => !line.includes('"event":"collector-trace"'));
        const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(records).toEqual([
          {
            event: "prestia-bank-scheduled-collection",
            runId: result.runIds[0],
            status: "failed",
            persistence: "persisted",
            artifactCount: 0,
            error: code,
          },
        ]);
        for (const privateValue of ["synthetic-provider-notice", "private-account-label"])
          expect(lines.join("\n")).not.toContain(privateValue);
      } finally {
        log.mockRestore();
        warn.mockRestore();
      }
    },
  );
  it("a daily run logs one result line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await createHandler({ collect: async () => collection() }).alarmCollection(env);
      const records = log.mock.calls
        .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
        .filter((record) => record.event !== "collector-trace");
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        event: "prestia-bank-scheduled-collection",
        status: "success",
        persistence: "persisted",
        artifactCount: 1,
      });
    } finally {
      log.mockRestore();
    }
  });
  it("traces each provider request of a failing run without the credentials", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const capture = (value: unknown) => {
      lines.push(JSON.parse(String(value)) as Record<string, unknown>);
    };
    const log = vi.spyOn(console, "log").mockImplementation(capture),
      warn = vi.spyOn(console, "warn").mockImplementation(capture),
      upstream = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("busy", { status: 503 }));
    try {
      const response = await createCollection({
        collect: async (input, fetcher = fetch) => {
          await fetcher(`https://bank.test/web/${input.userId}/login`, {
            method: "POST",
            body: `password=${input.password}`,
          });
          throw new Error(`refused ${input.userId} ${input.password}`);
        },
      })(env);
      expect(response.body).toMatchObject({ status: "failed" });
      const trace = lines.filter((line) => line.event === "collector-trace");
      expect(trace.map((line) => [line.op, line.outcome])).toContainEqual([
        "recludat-login",
        "success",
      ]);
      expect(trace.filter((line) => line.op === "collect")).toEqual([
        expect.objectContaining({ source: "prestia-bank", op: "collect", outcome: "started" }),
        expect.objectContaining({
          op: "collect",
          kind: "http",
          method: "POST",
          host: "bank.test",
          path: "/web/*/login",
          status: 503,
        }),
        expect.objectContaining({
          op: "collect",
          kind: "op",
          outcome: "failed",
          message: "refused <secret> <secret>",
        }),
      ]);
      for (const secret of ["syntheticuser12", "syntheticpassword", "synthetic-token"])
        expect(JSON.stringify(trace)).not.toContain(secret);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      upstream.mockRestore();
    }
  });
  // ADR 0140: the client's login hook records the sign-on through the core D1
  // before the password POST. This suite binds no SCHEDULE_DB, so the hook's
  // line names what it would have written, and the run goes ahead.
  it("records the app sign-on before the password POST and goes on without a database", async () => {
    const warned: unknown[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((value) => {
      warned.push(JSON.parse(String(value)));
    });
    try {
      let hooked = 0;
      const response = await createCollection({
        collect: async (input) => {
          await input.beforeLogin?.();
          hooked++;
          return collection();
        },
      })(env);
      expect(hooked).toBe(1);
      expect(response.body).toMatchObject({ status: "success" });
      expect(warned).toContainEqual({
        event: "provider-login-unrecorded",
        source: "prestia-bank",
        channel: "mobile-app",
        reason: "no_database",
      });
    } finally {
      warn.mockRestore();
    }
  });
  it("never persists executable or authentication material injected into a body", async () => {
    const collect = vi.fn(async () => ({
      ...collection(),
      body: collection().body.replace(
        "</form>",
        '<input name="password" value="private-password"></form>',
      ),
    }));
    const response = await createCollection({ collect })(env);
    expect(response.httpStatus).toBe(502);
    expect(response.body).toMatchObject({
      persistence: "failed",
      error: "persistence-failed",
    });
  });
  it("does not acknowledge a failed persistence as successful acquisition", async () => {
    const handler = createCollection({
      collect: async () => collection(),
      persist: async () => {
        throw Error("private-r2-error");
      },
    });
    const response = await handler(env);
    expect(response.httpStatus).toBe(502);
    expect(response.body).toMatchObject({
      persistence: "failed",
      error: "persistence-failed",
    });
  });
});
