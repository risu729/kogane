import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import iconv from "iconv-lite";
import {
  readTerminal,
  listTerminals,
  verifyReferencedObjects,
} from "../../../packages/collection/src/index";
import {
  mizuhoAccountHtml,
  mizuhoHistoryHtml,
} from "../../../packages/parsers/test/mizuho-fixture";
import {
  parseAccountPage,
  parseHistoryPage,
  sanitizeMizuhoPage,
} from "../../../packages/parsers/src/parsers/mizuho-html";
import { createHandler, createCollection } from "../src/worker";
import { persistMizuhoRun } from "../src/storage";
import { loginMizuho } from "../src/login";
import {
  collectMizuho,
  MizuhoClientError,
  type MizuhoCollection,
  type MizuhoSession,
} from "../src/client";

const session: MizuhoSession = {
  origin: "https://web1.ib.mizuhobank.co.jp",
  cookies: "JSESSIONID=synthetic-private-cookie",
  userAgent: "Synthetic browser",
  referer: "https://web1.ib.mizuhobank.co.jp/servlet/BALINQ0301002B.do",
  form: {
    name: "ACCHST_04110B",
    fields: {
      _FRAMEID: "frame",
      _TARGETID: "frame",
      _LUID: "private-luid",
      _TOKEN: "synthetic-private-token",
      _FORMID: "ACCHST_04110B",
      _SUBINDEX: "",
      POSTKEY: "private-postkey",
    },
  },
};
const request = (body = JSON.stringify(session), token = "local-test-only") =>
  new Request("https://collector.test/trigger", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });
function collection(partial = false): MizuhoCollection {
  const accountHtml = sanitizeMizuhoPage(mizuhoAccountHtml());
  const historyHtml = sanitizeMizuhoPage(
    mizuhoHistoryHtml(undefined, undefined, partial ? "2" : "1"),
  );
  const accounts = parseAccountPage(accountHtml).accounts;
  return {
    session,
    accounts,
    histories: [parseHistoryPage(historyHtml, accounts[0]!)],
    partial,
    issues: partial ? ["history-pagination-unverified"] : [],
    statementIssues: [],
    failedUnits: [],
    failedUnitCodes: {},
    artifacts: [
      {
        artifactKey: "account-list.html",
        unitKey: "account-list",
        dataset: "mizuho-account-list-html",
        body: accountHtml,
        mediaType: "text/html",
        partial: false,
      },
      {
        artifactKey: "ordinary/001-1234567/history/1-1.html",
        unitKey: "ordinary:001:1234567:page:1:1",
        dataset: "mizuho-ordinary-history-html",
        body: historyHtml,
        mediaType: "text/html",
        partial,
      },
    ],
  };
}
async function manifestFor(response: Awaited<ReturnType<ReturnType<typeof createCollection>>>) {
  const result = response.body as { runId: string };
  const terminal = await readTerminal(env.DATA, "mizuho-bank", result.runId);
  if (terminal.outcome !== "found") throw new Error("terminal-not-found");
  return terminal.manifest;
}

describe("Mizuho Worker and shared DATA integration", () => {
  it.each([
    "form-count",
    "field-value",
    "missing-token",
    "credential-controls",
    "entry-base",
    "post-login-form",
  ] as const)("records the %s login refusal with closed fields only", async (check) => {
    const page = (name: string, controls = "") =>
      `<html><head><base href="https://web1.ib.mizuhobank.co.jp/servlet/"></head><body><p>private-provider-sentinel</p><form name="${name}">${Object.entries(
        {
          _FORMID: name,
          _FRAMEID: "frame",
          _TARGETID: "frame",
          _LUID: "private-luid",
          _TOKEN: "private-token",
          _SUBINDEX: "",
          POSTKEY: "private-postkey",
        },
      )
        .map(([key, value]) => `<input type="hidden" name="${key}" value="${value}">`)
        .join("")}${controls}</form></body></html>`;
    const customer = page("LOGBNK_00000B", '<input type="text" name="txbCustNo">');
    const first =
      check === "form-count"
        ? "<p>private-provider-sentinel</p>"
        : check === "field-value"
          ? customer.replace(
              "</form>",
              '<input type="hidden" name="_TOKEN" value="private-duplicate"></form>',
            )
          : check === "missing-token"
            ? customer.replace('value="private-token"', 'value=""')
            : check === "credential-controls"
              ? customer.replace('<input type="text" name="txbCustNo">', "")
              : check === "entry-base"
                ? customer.replace(/<base[^>]*>/u, "")
                : customer;
    const pages = [
      first,
      page("LOGBNK_00005B", '<input type="password" name="PASSWD_LoginPwdInput">'),
      page("BALINQ_03010B"),
    ];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const execute = createCollection({
        login: (options) =>
          loginMizuho({
            ...options,
            fetcher: async () =>
              new Response(pages.shift(), { headers: { "content-type": "text/html" } }),
          }),
      });
      await execute({
        ...env,
        MIZUHO_CUSTOMER_NUMBER: "12345678",
        MIZUHO_LOGIN_PASSWORD: "SyntheticPassword123",
      });
      const record = log.mock.calls
        .map(([value]) => JSON.parse(String(value)))
        .find((value) => value.event === "mizuho-collection-result");
      expect(record).toMatchObject({
        errorCode: "login-unrecognized-page",
        loginCheck: check,
        httpStatusClass: "2xx",
        expectedForm: check === "post-login-form" ? "MENTOP_02000B" : "LOGBNK_00000B",
      });
      for (const forbidden of ["private", "SyntheticPassword", "12345678", "https://", "<html"])
        expect(JSON.stringify(record)).not.toContain(forbidden);
    } finally {
      log.mockRestore();
    }
  });

  it("traces each provider request of a failing login without the credentials", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const capture = (value: unknown) => {
      lines.push(JSON.parse(String(value)) as Record<string, unknown>);
    };
    const log = vi.spyOn(console, "log").mockImplementation(capture);
    const warn = vi.spyOn(console, "warn").mockImplementation(capture);
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("busy", { status: 503 }));
    try {
      const execute = createCollection({
        login: async (options) => {
          await options.fetcher!(
            "https://web1.ib.mizuhobank.co.jp/servlet/LOGBNK0000000B.do?SyntheticPassword123=1",
            { method: "POST", body: "pw=SyntheticPassword123" },
          );
          throw new MizuhoClientError("login-http-error");
        },
      });
      await execute({
        ...env,
        MIZUHO_CUSTOMER_NUMBER: "12345678",
        MIZUHO_LOGIN_PASSWORD: "SyntheticPassword123",
      });
      const trace = lines.filter((line) => line.event === "collector-trace");
      expect(trace).toEqual([
        expect.objectContaining({ stage: "login", op: "login", kind: "op", outcome: "started" }),
        expect.objectContaining({
          stage: "login",
          op: "login",
          kind: "http",
          method: "POST",
          host: "web1.ib.mizuhobank.co.jp",
          path: "/servlet/LOGBNK0000000B.do",
          status: 503,
        }),
        expect.objectContaining({
          stage: "login",
          op: "login",
          kind: "op",
          outcome: "failed",
        }),
      ]);
      for (const forbidden of ["SyntheticPassword", "12345678"])
        expect(JSON.stringify(trace)).not.toContain(forbidden);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      upstream.mockRestore();
    }
  });

  it("logs a refused login page's title and heading as a redacted trace page line", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const capture = (value: unknown) => {
      lines.push(JSON.parse(String(value)) as Record<string, unknown>);
    };
    const log = vi.spyOn(console, "log").mockImplementation(capture);
    const warn = vi.spyOn(console, "warn").mockImplementation(capture);
    try {
      const execute = createCollection({
        login: async (options) => {
          options.onRefusedPage!({
            url: "https://web1.ib.mizuhobank.co.jp/servlet/LOGBNK0000001B.do",
            title: "お客さま番号 12345678 は拒否されました",
            notice: "Access Denied",
          });
          throw new MizuhoClientError("login-http-error");
        },
      });
      await execute({
        ...env,
        MIZUHO_CUSTOMER_NUMBER: "12345678",
        MIZUHO_LOGIN_PASSWORD: "SyntheticPassword123",
      });
      const pages = lines.filter(
        (line) => line.event === "collector-trace" && line.kind === "page",
      );
      expect(pages).toEqual([
        expect.objectContaining({
          stage: "login",
          op: "login",
          host: "web1.ib.mizuhobank.co.jp",
          path: "/servlet/LOGBNK0000001B.do",
          notice: "Access Denied",
        }),
      ]);
      expect(String(pages[0]!.title)).toContain("<secret>");
      expect(JSON.stringify(lines)).not.toContain("12345678");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("accumulates each timed phase across repeated account-list, history and statement reads", async () => {
    let clock = 0;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const execute = createCollection({
        monotonicNow: () => clock,
        login: async () => {
          clock += 10;
          return session;
        },
        collect: async ({ onPhase }) => {
          onPhase?.("account-list");
          clock += 20;
          onPhase?.("history");
          clock += 30;
          onPhase?.("account-list");
          clock += 5;
          onPhase?.("history");
          clock += 7;
          onPhase?.("statement");
          clock += 3;
          return collection();
        },
        persist: async (bucket, input) => {
          clock += 40;
          return persistMizuhoRun(bucket, input);
        },
      });
      await execute(env);
      const record = log.mock.calls
        .map(([value]) => JSON.parse(String(value)))
        .find((value) => value.event === "mizuho-collection-result");
      expect(record.phaseDurationsMs).toEqual({
        login: 10,
        "account-list": 25,
        history: 37,
        statement: 3,
        persistence: 40,
      });
    } finally {
      log.mockRestore();
    }
  });

  it("persists an unexpected history TypeError as internal-error on the unit and safe log", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const accountPage = mizuhoAccountHtml()
        .replace(
          '<form name="BALINQ_03010B">',
          `<form name="BALINQ_03010B">${Object.entries({
            ...session.form.fields,
            _FORMID: "BALINQ_03010B",
          })
            .map(([key, value]) => `<input type="hidden" name="${key}" value="${value}">`)
            .join("")}`,
        )
        .replace(
          'type="button"',
          `type="button" onclick="doTransaction('/BALINQ0301002B','0',false,null,this.form,null,null)"`,
        );
      const execute = createCollection({
        login: async () => session,
        collect: (options) =>
          collectMizuho({
            ...options,
            fetcher: async () =>
              new Response(new Uint8Array(iconv.encode(accountPage, "shift_jis")), {
                headers: { "content-type": "text/html" },
              }),
            onPhase: (phase) => {
              options.onPhase?.(phase);
              if (phase === "history") throw new TypeError("private-programming-error");
            },
          }),
      });
      const result = await execute(env);
      const terminal = await manifestFor(result);
      expect(terminal.units.some((unit) => unit.safeErrorCode === "internal-error")).toBe(true);
      const record = log.mock.calls
        .map(([value]) => JSON.parse(String(value)))
        .find((value) => value.event === "mizuho-collection-result");
      expect(record.issueCodes).toContain("internal-error");
      expect(JSON.stringify(record)).not.toContain("read-parse-error");
      expect(JSON.stringify(record)).not.toContain("private-programming-error");
    } finally {
      log.mockRestore();
    }
  });

  for (const scenario of ["success", "collection-failure", "persistence-failure"] as const) {
    it.each(["configuration", "login", "collection", "persistence", "result", "all"] as const)(
      `a throwing %s log sink preserves the alarm ${scenario} and attempt counts`,
      async (sink) => {
        let thrownLogs = 0;
        const log = vi.spyOn(console, "log").mockImplementation((value) => {
          const record = JSON.parse(String(value)) as { event: string; phase?: string };
          if (
            sink === "all" ||
            record.phase === sink ||
            (sink === "result" && record.event === "mizuho-collection-result")
          ) {
            thrownLogs++;
            throw new Error("private-logger-failure");
          }
        });
        const login = vi.fn(async () => session);
        const collect = vi.fn(async () => {
          if (scenario === "collection-failure") throw new MizuhoClientError("read-http-error");
          return collection();
        });
        const persist = vi.fn<typeof persistMizuhoRun>(async (bucket, input) => {
          if (scenario === "persistence-failure") throw new Error("private-storage-failure");
          return persistMizuhoRun(bucket, input);
        });
        try {
          const result = await createHandler({ login, collect, persist }).alarmCollection(env);
          // A run whose terminal was not written is not reported as a run.
          expect(result).toEqual({
            status: scenario === "success" ? "completed" : "failed",
            runIds: scenario === "persistence-failure" ? [] : [expect.any(String)],
            failureCode: scenario === "success" ? null : "collection_failed",
          });
          expect(login).toHaveBeenCalledTimes(1);
          expect(collect).toHaveBeenCalledTimes(1);
          expect(persist).toHaveBeenCalledTimes(1);
          expect(thrownLogs).toBeGreaterThan(0);
          const runId = persist.mock.calls[0]![1].runId;
          if (scenario !== "persistence-failure") expect(result.runIds).toEqual([runId]);
          const terminal = await readTerminal(env.DATA, "mizuho-bank", runId);
          if (scenario === "persistence-failure") expect(terminal.outcome).toBe("missing");
          else {
            expect(terminal.outcome).toBe("found");
            if (terminal.outcome !== "found") throw new Error("terminal-not-found");
            expect(terminal.manifest.providerOutcome).toBe(
              scenario === "success" ? "success" : "failed",
            );
            expect(terminal.manifest.artifacts).toHaveLength(scenario === "success" ? 2 : 0);
          }
        } finally {
          log.mockRestore();
        }
      },
    );
  }
  it.each(["success", "login-failure", "persistence-failure"] as const)(
    "throwing every log preserves legacy scheduled %s without retries",
    async (scenario) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {
        throw new Error("private-logger-failure");
      });
      const login = vi.fn(async () => {
        if (scenario === "login-failure") throw new MizuhoClientError("login-challenge-required");
        return session;
      });
      const collect = vi.fn(async () => collection());
      const persist = vi.fn<typeof persistMizuhoRun>(async (bucket, input) => {
        if (scenario === "persistence-failure") throw new Error("private-storage-failure");
        return persistMizuhoRun(bucket, input);
      });
      const controller = { scheduledTime: Date.now(), cron: "25 21 * * *", noRetry: vi.fn() };
      try {
        const scheduled = createHandler({ login, collect, persist }).scheduled(controller, env);
        if (scenario === "success") await expect(scheduled).resolves.toBeUndefined();
        else await expect(scheduled).rejects.toThrow("mizuho-scheduled-collection-failed");
        expect(controller.noRetry).toHaveBeenCalledTimes(1);
        expect(login).toHaveBeenCalledTimes(1);
        expect(collect).toHaveBeenCalledTimes(scenario === "login-failure" ? 0 : 1);
        expect(persist).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
      }
    },
  );
  it.each(["success", "pagination", "acquisition", "login", "persistence"] as const)(
    "logs a safe result on the production alarm path: %s",
    async (scenario) => {
      const collected = collection(scenario === "pagination" || scenario === "acquisition");
      if (scenario === "acquisition") {
        collected.failedUnits = ["private-account-key"];
        collected.issues = ["read-http-error", "private-provider-message", "read-http-error"];
      }
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const handler = createHandler({
          login: async () => {
            if (scenario === "login") throw new MizuhoClientError("login-challenge-required");
            return session;
          },
          collect: async () => collected,
          persist:
            scenario === "persistence"
              ? async () => {
                  throw new Error("private-storage-response");
                }
              : persistMizuhoRun,
        });
        const result = await handler.alarmCollection(env);
        expect(result.status).toBe(
          ["login", "persistence"].includes(scenario) ? "failed" : "completed",
        );
        const records = log.mock.calls.map(([value]) => JSON.parse(String(value)));
        const results = records.filter((r) => r.event === "mizuho-collection-result");
        expect(results).toHaveLength(1);
        // The persistence failure wrote no terminal, so the alarm names no run.
        // The diagnostic still names the attempted run, so it can be followed.
        if (scenario === "persistence") {
          expect(result.runIds).toEqual([]);
          expect(results[0].runId).toEqual(expect.any(String));
        } else expect(results[0].runId).toBe(result.runIds[0]);
        if (scenario === "acquisition")
          expect(results[0]).toMatchObject({
            providerOutcome: "partial",
            coverageStatus: "partial",
            coverageReason: "collection-incomplete",
            failedUnitCount: 1,
            issueCodes: ["read-http-error", "unclassified-collection-issue"],
          });
        if (scenario === "login")
          expect(results[0]).toMatchObject({
            providerOutcome: "failed",
            errorCode: "login-challenge-required",
            failurePhase: "login",
          });
        if (scenario === "persistence")
          expect(results[0]).toMatchObject({
            providerOutcome: "success",
            persistence: "failed",
            persistenceErrorCode: "persistence-failed",
          });
        const text = JSON.stringify(records);
        for (const forbidden of ["private", "syntheticpassword", "1234567", "https://", "<html"])
          expect(text).not.toContain(forbidden);
      } finally {
        log.mockRestore();
      }
    },
  );
  it("rejects retired triggers before reading sessions or calling the bank", async () => {
    let called = false;
    const login = vi.fn(async () => session);
    const handler = createHandler({
      login,
      collect: async () => {
        called = true;
        return collection();
      },
      persist: persistMizuhoRun,
    });
    expect((await handler.fetch(request("private-invalid", "wrong-token"), env)).status).toBe(404);
    expect((await handler.fetch(request("private-invalid"), env)).status).toBe(404);
    expect((await handler.fetch(request("x".repeat(96 * 1024 + 1)), env)).status).toBe(404);
    expect((await handler.fetch(request("{}", "wrong-token"), env)).status).toBe(404);
    for (const invalid of ["null", "[]", '{"password":"syntheticpassword"}', '{"session":{}}'])
      expect((await handler.fetch(request(invalid), env)).status).toBe(404);
    expect(login).not.toHaveBeenCalled();
    expect(called).toBe(false);
  });
  it("the internal executor logs in once with configured credentials and retains no authentication data", async () => {
    const login = vi.fn(async () => session);
    const collect = vi.fn(async () => collection());
    const handler = createCollection({ login, collect, persist: persistMizuhoRun });
    const response = await handler(env);
    expect(response.httpStatus).toBe(200);
    expect(login).toHaveBeenCalledExactlyOnceWith({
      customerNumber: "0000000000",
      password: "syntheticpassword",
      fetcher: expect.any(Function),
      onRefusedPage: expect.any(Function),
    });
    expect(collect).toHaveBeenCalledExactlyOnceWith({
      session,
      onPhase: expect.any(Function),
      fetcher: expect.any(Function),
    });
    const text = JSON.stringify(response.body);
    const manifest = await manifestFor(response);
    const persisted = [JSON.stringify(manifest)];
    for (const item of manifest.artifacts)
      persisted.push(await (await env.DATA.get(item.storageRef.key))!.text());
    for (const secret of [
      "0000000000",
      "syntheticpassword",
      "synthetic-private-cookie",
      "synthetic-private-token",
    ])
      expect(text + persisted.join("\n")).not.toContain(secret);
  });
  it("retires explicit-session injection without reading credentials or logging in", async () => {
    const login = vi.fn(async () => {
      throw new Error("must-not-login");
    });
    const handler = createHandler({
      login,
      collect: async () => collection(),
      persist: persistMizuhoRun,
    });
    const response = await handler.fetch(request(), {
      ...env,
      MIZUHO_CUSTOMER_NUMBER: "",
      MIZUHO_LOGIN_PASSWORD: "",
    });
    expect(response.status).toBe(404);
    expect(login).not.toHaveBeenCalled();
  });
  it.each(["MIZUHO_CUSTOMER_NUMBER", "MIZUHO_LOGIN_PASSWORD"] as const)(
    "fails closed before login when %s is missing",
    async (secret) => {
      const login = vi.fn(async () => session);
      const collect = vi.fn(async () => collection());
      const handler = createCollection({ login, collect, persist: persistMizuhoRun });
      const response = await handler({ ...env, [secret]: "" });
      expect(response.httpStatus).toBe(502);
      expect(response.body).toMatchObject({
        status: "failed",
        error: "mizuho-credentials-missing",
        artifactCount: 0,
      });
      expect(login).not.toHaveBeenCalled();
      expect(collect).not.toHaveBeenCalled();
      expect((await manifestFor(response)).providerOutcome).toBe("failed");
    },
  );
  it("records an authentication challenge as a failed run without credential retries", async () => {
    const login = vi.fn(async () => {
      throw new MizuhoClientError("login-challenge-required");
    });
    const collect = vi.fn(async () => collection());
    const handler = createCollection({ login, collect, persist: persistMizuhoRun });
    const response = await handler(env);
    expect(response.httpStatus).toBe(502);
    expect(response.body).toMatchObject({
      error: "login-challenge-required",
      artifactCount: 0,
    });
    expect(login).toHaveBeenCalledTimes(1);
    expect(collect).not.toHaveBeenCalled();
    const manifest = await manifestFor(response);
    expect(manifest.providerOutcome).toBe("failed");
    expect(manifest.artifacts).toEqual([]);
  });
  it.each([false, true])(
    "runs daily collection through the shared persistence path (partial=%s)",
    async (partial) => {
      const login = vi.fn(async () => session);
      const collect = vi.fn(async () => collection(partial));
      const controller = { scheduledTime: Date.now(), cron: "25 21 * * *", noRetry: vi.fn() };
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const handler = createHandler({ login, collect, persist: persistMizuhoRun });
        await handler.scheduled(controller, env);
        expect(controller.noRetry).toHaveBeenCalledTimes(1);
        expect(login).toHaveBeenCalledTimes(1);
        expect(collect).toHaveBeenCalledTimes(1);
        const records = log.mock.calls.map(([value]) => JSON.parse(String(value)));
        expect(
          records.filter((r) => r.event === "mizuho-collection-phase").map((r) => r.phase),
        ).toEqual(["configuration", "login", "collection", "persistence"]);
        const result = records.find((r) => r.event === "mizuho-collection-result");
        expect(result).toEqual({
          event: "mizuho-collection-result",
          runId: expect.any(String),
          status: partial ? "partial" : "success",
          artifactCount: 2,
          persistence: "persisted",
          providerOutcome: "success",
          coverageStatus: partial ? "partial" : "unknown",
          coverageReason: partial ? "history-pagination-unverified" : "first-page-scope-unverified",
          accountCount: 1,
          historyCount: 1,
          failedUnitCount: 0,
          issueCodes: partial ? ["history-pagination-unverified"] : [],
          statementFileCount: 0,
          statementIssueCount: 0,
          statementIssueCodes: [],
          phaseDurationsMs: {
            login: expect.any(Number),
            "account-list": 0,
            history: 0,
            statement: 0,
            persistence: expect.any(Number),
          },
        });
        const terminal = await readTerminal(env.DATA, "mizuho-bank", result.runId);
        expect(terminal.outcome).toBe("found");
        if (terminal.outcome !== "found") throw new Error("terminal-not-found");
        expect(terminal.manifest.providerOutcome).toBe("success");
        expect(terminal.manifest.coverageStatus).toBe(partial ? "partial" : "unknown");
      } finally {
        log.mockRestore();
      }
    },
  );
  it("marks scheduled login failure without retries or sensitive logs", async () => {
    const login = vi.fn(async () => {
      throw new Error("syntheticpassword private provider response");
    });
    const collect = vi.fn(async () => collection());
    const controller = { scheduledTime: Date.now(), cron: "25 21 * * *", noRetry: vi.fn() };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const handler = createHandler({ login, collect, persist: persistMizuhoRun });
      await expect(handler.scheduled(controller, env)).rejects.toThrow(
        "mizuho-scheduled-collection-failed",
      );
      expect(controller.noRetry).toHaveBeenCalledTimes(1);
      expect(login).toHaveBeenCalledTimes(1);
      expect(collect).not.toHaveBeenCalled();
      const records = log.mock.calls.map(([value]) => JSON.parse(String(value)));
      const message = JSON.stringify(records.find((r) => r.event === "mizuho-collection-result"));
      expect(message).not.toContain("syntheticpassword");
      expect(message).not.toContain("private");
      const result = JSON.parse(message) as { runId: string };
      expect(result).toEqual({
        event: "mizuho-collection-result",
        runId: expect.any(String),
        status: "failed",
        artifactCount: 0,
        persistence: "persisted",
        providerOutcome: "failed",
        coverageStatus: "unknown",
        coverageReason: "collection-unavailable",
        accountCount: 0,
        historyCount: 0,
        failedUnitCount: 0,
        issueCodes: [],
        statementFileCount: 0,
        statementIssueCount: 0,
        statementIssueCodes: [],
        errorCode: "internal-error",
        failurePhase: "login",
        phaseDurationsMs: {
          login: expect.any(Number),
          "account-list": 0,
          history: 0,
          statement: 0,
          persistence: expect.any(Number),
        },
      });
      const terminal = await readTerminal(env.DATA, "mizuho-bank", result.runId);
      expect(terminal.outcome).toBe("found");
      if (terminal.outcome !== "found") throw new Error("terminal-not-found");
      expect(terminal.manifest.providerOutcome).toBe("failed");
      expect(terminal.manifest.artifacts).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });
  it("writes sanitized objects and a verifiable terminal, without exposing sessions", async () => {
    const handler = createCollection({
      login: async () => session,
      collect: async () => collection(),
      persist: persistMizuhoRun,
    });
    const response = await handler(env);
    expect(response.httpStatus).toBe(200);
    const publicText = JSON.stringify(response.body);
    expect(publicText).not.toContain("synthetic-private");
    expect(publicText).not.toContain("1234567");
    const manifest = await manifestFor(response);
    expect(manifest.providerOutcome).toBe("success");
    expect(manifest.coverageStatus).toBe("unknown");
    expect(manifest.artifacts).toHaveLength(2);
    expect(manifest.transformations).toHaveLength(2);
    expect((await verifyReferencedObjects(env.DATA, manifest)).outcome).toBe("ok");
    for (const artifact of manifest.artifacts) {
      const object = await env.DATA.get(artifact.storageRef.key);
      const text = await object!.text();
      expect(text).not.toContain("synthetic-private");
      expect(text).not.toContain("POSTKEY");
      expect(text).not.toContain("<input");
    }
  });
  it("keeps statement files byte for byte as provider exports, with no step (ADR 0136)", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4\nsynthetic\n%%EOF\n");
    const csv = new Uint8Array(iconv.encode("支店名,テスト\r\n明細通番,日付\r\n", "shift_jis"));
    const base = collection();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const handler = createCollection({
        login: async () => session,
        collect: async () => ({
          ...base,
          statementIssues: ["statement-invalid-pdf"],
          artifacts: [
            ...base.artifacts,
            {
              artifactKey: "ordinary/001-1234567/statement/20260901-20261110.csv",
              unitKey: "ordinary:001:1234567:statement-csv:20260901:20261110",
              dataset: "mizuho-ordinary-statement-csv",
              body: csv,
              mediaType: "text/csv",
              partial: false,
            },
            {
              artifactKey: "ordinary/001-1234567/statement/20260901-20261110.pdf",
              unitKey: "ordinary:001:1234567:statement-pdf:20260901:20261110",
              dataset: "mizuho-ordinary-statement-pdf",
              body: pdf,
              mediaType: "application/pdf",
              partial: false,
            },
          ],
        }),
        persist: persistMizuhoRun,
      });
      const response = await handler(env);
      // A statement issue never makes the run partial: balances still publish.
      expect(response.httpStatus).toBe(200);
      const manifest = await manifestFor(response);
      expect(manifest.providerOutcome).toBe("success");
      expect((await verifyReferencedObjects(env.DATA, manifest)).outcome).toBe("ok");
      const files = manifest.artifacts.filter((a) => a.role === "provider_export");
      expect(files.map((a) => [a.mediaType, a.byteSize])).toEqual([
        ["text/csv", csv.byteLength],
        ["application/pdf", pdf.byteLength],
      ]);
      expect(manifest.transformations.map((t) => t.outputArtifactKey)).toEqual([
        "account-list.html",
        "ordinary/001-1234567/history/1-1.html",
      ]);
      expect(
        manifest.units.filter((u) => u.unitKind === "document").map((u) => u.coverageStatus),
      ).toEqual(["complete", "complete"]);
      for (const [artifact, bytes] of [
        [files[0]!, csv],
        [files[1]!, pdf],
      ] as const) {
        const object = await env.DATA.get(artifact.storageRef.key);
        expect(new Uint8Array(await object!.arrayBuffer())).toEqual(bytes);
      }
      const record = log.mock.calls
        .map(([value]) => {
          try {
            return JSON.parse(String(value));
          } catch {
            return undefined;
          }
        })
        .find((value) => value?.event === "mizuho-collection-result");
      expect(record).toMatchObject({
        status: "success",
        statementFileCount: 2,
        statementIssueCount: 1,
        statementIssueCodes: ["statement-invalid-pdf"],
      });
    } finally {
      log.mockRestore();
    }
  });
  it("keeps successful page acquisition distinct from incomplete history coverage", async () => {
    const handler = createCollection({
      login: async () => session,
      collect: async () => collection(true),
      persist: persistMizuhoRun,
    });
    const response = await handler(env);
    expect(response.httpStatus).toBe(207);
    const manifest = await manifestFor(response);
    expect(manifest.providerOutcome).toBe("success");
    expect(manifest.coverageStatus).toBe("partial");
    expect(manifest.units.find((u) => u.unitKey.startsWith("ordinary:"))?.coverageStatus).toBe(
      "partial",
    );
    expect(manifest.ranges).toEqual([]);
  });
  it("records expiration as a failed acquisition without an empty-success observation", async () => {
    const handler = createCollection({
      login: async () => session,
      collect: async () => {
        throw new MizuhoClientError("authentication-required");
      },
      persist: persistMizuhoRun,
    });
    const response = await handler(env);
    expect(response.httpStatus).toBe(502);
    const manifest = await manifestFor(response);
    expect(manifest.providerOutcome).toBe("failed");
    expect(manifest.artifacts).toEqual([]);
    expect(manifest.units[0]?.safeErrorCode).toBe("authentication-required");
    expect(manifest.safeErrorCode).toBe("authentication-required");
  });
  it("names the closed code of a history unit that failed after the account list", async () => {
    const partial = collection();
    partial.partial = true;
    partial.issues = ["read-http-error"];
    partial.failedUnits = ["ordinary:001:7654321"];
    partial.failedUnitCodes = { "ordinary:001:7654321": "read-http-error" };
    const handler = createCollection({
      login: async () => session,
      collect: async () => partial,
      persist: persistMizuhoRun,
    });
    const manifest = await manifestFor(await handler(env));
    const failed = manifest.units.find((unit) => unit.unitKey === "ordinary:001:7654321");
    expect(failed?.safeErrorCode).toBe("read-http-error");
  });
  it("keeps the generic code for a code outside the collector's closed set", async () => {
    const partial = collection();
    partial.partial = true;
    partial.failedUnits = ["ordinary:001:7654321"];
    partial.failedUnitCodes = { "ordinary:001:7654321": "Provider text" };
    const handler = createCollection({
      login: async () => session,
      collect: async () => partial,
      persist: persistMizuhoRun,
    });
    const manifest = await manifestFor(await handler(env));
    const failed = manifest.units.find((unit) => unit.unitKey === "ordinary:001:7654321");
    expect(failed?.safeErrorCode).toBe("collection-unit-failed");
  });
  it("cannot publish a terminal when sanitization or persistence fails", async () => {
    const before = await listTerminals(env.DATA, { source: "mizuho-bank" });
    const invalid = collection();
    const first = invalid.artifacts[0]!;
    if (first.mediaType !== "text/html") throw new Error("expected-html-artifact");
    first.body = first.body.replace(
      "</form>",
      '<input type="hidden" value="synthetic-private-token"></form>',
    );
    const handler = createCollection({
      login: async () => session,
      collect: async () => invalid,
      persist: persistMizuhoRun,
    });
    expect((await handler(env)).httpStatus).toBe(502);
    expect(await listTerminals(env.DATA, { source: "mizuho-bank" })).toEqual(before);
    const failedWrite = createCollection({
      login: async () => session,
      collect: async () => collection(),
      persist: async () => {
        throw new Error("synthetic-private-cookie");
      },
    });
    const response = await failedWrite(env);
    expect(response.httpStatus).toBe(502);
    expect(JSON.stringify(response.body)).not.toContain("synthetic-private");
  });
});
