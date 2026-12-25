import { describe, expect, spyOn, test } from "bun:test";
import { collect, writeLine } from "../container/collect.mjs";

const RUN_ID = "11111111-1111-4111-8111-111111111111";

async function run(options = {}) {
  const records = [],
    logs = [],
    closed = [],
    selectedValues = [],
    listeners = { response: [], requestfailed: [], framenavigated: [] };
  let attempts = 0,
    credentialFills = 0,
    paused;
  const cdpCommands = [];
  const timeout = () =>
    Object.assign(new Error("private-challenge-text"), { name: "TimeoutError" });
  const failure = (stage) => {
    if (options.failureStage === stage)
      throw Object.hasOwn(options, "failureValue")
        ? options.failureValue
        : new Error("private-provider-text");
  };
  const pageResponse = (url) => ({
    status: () => options.httpStatus ?? 200,
    url: () => url,
    headers: () => ({ "content-type": "text/html" }),
    request: () => ({ resourceType: () => "document", method: () => "GET", url: () => url }),
  });
  const mainFrame = { url: () => "https://private-provider.test/login?session=private-query" };
  const loginPost = () =>
    paused({
      requestId: `post-${cdpCommands.length}`,
      request: { method: "POST", url: "https://private-provider.test/login/post" },
    });
  const page = {
    context: () => ({
      async newCDPSession() {
        return {
          on: (_event, listener) => (paused = listener),
          async send(method) {
            cdpCommands.push(method);
          },
        };
      },
    }),
    on(event, listener) {
      listeners[event]?.push(listener);
    },
    mainFrame: () => mainFrame,
    setDefaultTimeout() {},
    async goto() {
      for (const listener of listeners.framenavigated) listener(mainFrame);
      for (const url of [
        "https://private-provider.test/login",
        "https://turnstile.example.test/challenge",
      ])
        for (const listener of listeners.response) listener(pageResponse(url));
    },
    async waitForFunction() {
      if (++attempts <= (options.challengeFailures ?? 0)) throw timeout();
    },
    async evaluate() {
      return { tokenLength: 0, denied: false };
    },
    frames() {
      return [];
    },
    locator(selector) {
      return {
        async fill() {
          credentialFills++;
        },
        async innerText() {
          return "";
        },
        async isVisible() {
          return selector !== "#usrId";
        },
        // The sign-off control, and its header on the page after it.
        async count() {
          return selector === "#logoutArea a:visible" ? 1 : 0;
        },
        async click() {
          if (options.logoutFailed) throw new Error("private-signoff-text");
        },
      };
    },
    async waitForURL() {},
    async waitForResponse() {
      return { ok: () => true };
    },
    getByRole() {
      return {
        async count() {
          return 1;
        },
        nth() {
          return {
            async isVisible() {
              return true;
            },
            async click() {},
          };
        },
      };
    },
    async waitForLoadState() {},
    async waitForTimeout() {},
  };
  const response = {
    write(line) {
      records.push(JSON.parse(line));
      return true;
    },
  };
  const deps = {
    async startRelay({ relayUrl }) {
      if (options.failureStage === "relay-start") throw new Error(`relay refused ${relayUrl}`);
      return {
        port: 1234,
        stats: () => ({}),
        async close() {
          closed.push("relay");
          if (Object.hasOwn(options, "relayCloseError")) throw options.relayCloseError;
        },
      };
    },
    async launchBrowser() {
      return {
        browser: { version: () => "synthetic" },
        context: {
          async route() {},
          async newPage() {
            if (options.newPageError) throw new Error("private-new-page-text");
            return page;
          },
        },
        async close() {
          closed.push("browser");
          if (Object.hasOwn(options, "browserCloseError")) throw options.browserCloseError;
        },
      };
    },
    pageSteps: {
      async visibleLoginButton() {
        return {
          async click() {
            for (let post = 0; post < (options.loginPosts ?? 1); post++) loginPost();
          },
        };
      },
      async openActivity() {
        failure("activity-open");
      },
      async findMonthSelect() {
        return {
          index: 0,
          months: options.months ?? [{ month: "2099-01", value: "synthetic" }],
        };
      },
      async selectMonth(_page, _index, value) {
        selectedValues.push(value);
      },
      async walkActivityPages(_page, stream, month) {
        failure("statement-read");
        await writeLine(stream, { type: "artifact", month, page: 1, pageCount: 1, html: "" });
      },
    },
    config: {
      loginUrl: "https://private-provider.test/login",
      loginPostPrefix: "https://private-provider.test/login/",
      allowedHosts: new Set(["private-provider.test", "turnstile.example.test"]),
      runtimeRevision: "synthetic",
      httpHostClass: (host) => (host === "private-provider.test" ? "globalpass" : "turnstile"),
    },
  };
  const spies = ["log", "warn", "error"].map((level) =>
    spyOn(console, level).mockImplementation((line) => logs.push(String(line))),
  );
  try {
    await collect(
      {
        mode: options.mode ?? "daily",
        user: "private-user",
        password: "private-password",
        relayToken: "private-token",
        relayUrl: `wss://private-relay.test/tcp?runId=${RUN_ID}`,
      },
      response,
      deps,
    );
    // `collector-trace` lines may carry an exception's first line (ADR
    // 0135); every other line and record stays closed-code.
    const isTrace = (line) => line.includes('"event":"collector-trace"');
    const closedLogs = logs.filter((line) => !isTrace(line));
    const traceLines = logs.filter(isTrace);
    expect(JSON.stringify(records) + closedLogs.join("\n")).not.toContain("private-");
    // A trace line never holds a credential or the relay URL.
    for (const value of [
      "private-user",
      "private-password",
      "private-token",
      "private-relay.test",
      "private-query",
    ])
      expect(traceLines.join("\n")).not.toContain(value);
    return {
      selectedValues,
      records,
      logs,
      closed,
      attempts,
      credentialFills,
      traceLines,
      cdpCommands,
    };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

describe("GLOBAL PASS container orchestration", () => {
  test("backfill walks every offered month and daily the newest two, newest first", async () => {
    const months = ["2099-01", "2099-03", "2099-02"].map((month) => ({
      month,
      value: `v-${month}`,
    }));
    for (const [mode, expected] of [
      ["backfill", ["2099-03", "2099-02", "2099-01"]],
      ["daily", ["2099-03", "2099-02"]],
    ]) {
      const { records, selectedValues } = await run({ mode, months });
      expect(records[0]).toMatchObject({
        type: "metadata",
        availableMonths: ["2099-03", "2099-02", "2099-01"],
        selectedMonths: expected,
      });
      expect(selectedValues).toEqual(expected.map((month) => `v-${month}`));
      expect(
        records.filter((record) => record.type === "artifact").map((record) => record.month),
      ).toEqual(expected);
    }
  });

  test("a failed step writes a trace line with its stage and first line, never a credential", async () => {
    const result = await run({ failureStage: "activity-open" });
    const lines = result.traceLines.map((line) => JSON.parse(line));
    expect(lines.find((line) => line.outcome === "failed")).toMatchObject({
      source: "prestia-globalpass",
      stage: "activity-open",
      op: "activity-open",
      kind: "op",
      message: "private-provider-text",
    });
    expect(lines.map((line) => line.op)).toContain("login-submit");
    expect(lines.every((line) => line.runId === RUN_ID)).toBe(true);
  });

  test("the bank's page responses and navigations are lines; the Turnstile host's are not", async () => {
    const result = await run();
    const lines = result.traceLines.map((line) => JSON.parse(line));
    const http = lines.filter((line) => line.kind === "http");
    expect(http.length).toBeGreaterThan(0);
    expect(http.every((line) => line.host === "private-provider.test")).toBe(true);
    expect(lines.some((line) => line.kind === "page" && line.path === "/login")).toBe(true);
  });

  test("a login answer that repeats the login POST sends it once and fails the run", async () => {
    const result = await run({ loginPosts: 3 });
    expect(result.cdpCommands).toEqual([
      "Network.enable",
      "Network.setBypassServiceWorker",
      "Fetch.enable",
      "Fetch.continueRequest",
      "Fetch.failRequest",
      "Fetch.failRequest",
    ]);
    expect(result.records).toEqual([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "Error",
        errorCode: "globalpass_login_submit_failed",
        stage: "login-submit",
        challengeAttempts: 1,
      },
    ]);
    const lines = result.traceLines.map((line) => JSON.parse(line));
    expect(lines.filter((line) => line.op === "login-repeat")).toHaveLength(1);
  });

  test("a failure before any page is one failed line without the relay URL", async () => {
    const result = await run({ failureStage: "relay-start" });
    const failed = result.traceLines
      .map((line) => JSON.parse(line))
      .filter((line) => line.outcome === "failed");
    expect(failed.map((line) => line.op)).toEqual(["relay-start"]);
  });

  test("a failure outside every step still writes a failed line", async () => {
    const result = await run({ newPageError: true });
    const failed = result.traceLines
      .map((line) => JSON.parse(line))
      .filter((line) => line.outcome === "failed");
    expect(failed.map((line) => line.op)).toEqual(["collection"]);
    expect(failed[0].message).toBe("private-new-page-text");
  });

  test("a sign-off failure writes a failed logout line", async () => {
    const result = await run({ logoutFailed: true });
    const lines = result.traceLines.map((line) => JSON.parse(line));
    expect(lines.find((line) => line.op === "logout" && line.outcome === "failed")).toMatchObject({
      message: "private-signoff-text",
    });
  });

  test("three challenge timeouts retain their stage, count and closed code through teardown", async () => {
    const result = await run({ challengeFailures: 3 });
    expect(result.records).toEqual([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "TimeoutError",
        errorCode: "globalpass_challenge_timeout",
        stage: "challenge",
        challengeAttempts: 3,
      },
    ]);
    expect(result.closed).toEqual(["browser", "relay"]);
    expect(result.credentialFills).toBe(0);
  });
  test("a later-stage failure keeps the successful challenge's attempt count", async () => {
    const result = await run({ challengeFailures: 1, failureStage: "activity-open" });
    expect(result.records).toEqual([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "Error",
        errorCode: "globalpass_activity_open_failed",
        stage: "activity-open",
        challengeAttempts: 2,
      },
    ]);
    expect(result.credentialFills).toBe(2);
  });
  test("both teardown operations run without replacing a primary challenge failure", async () => {
    const result = await run({
      challengeFailures: 3,
      browserCloseError: new Error("private-browser"),
      relayCloseError: new Error("private-relay"),
    });
    expect(result.closed).toEqual(["browser", "relay"]);
    expect(result.records).toEqual([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "TimeoutError",
        errorCode: "globalpass_challenge_timeout",
        stage: "challenge",
        challengeAttempts: 3,
      },
    ]);
  });
  test.each(["browser", "relay"])(
    "a %s teardown error after collection still fails the run",
    async (stage) => {
      const result = await run({ [`${stage}CloseError`]: new Error("private-cleanup") });
      expect(result.closed).toEqual(["browser", "relay"]);
      expect(result.records.at(-1)).toMatchObject({
        type: "error",
        errorCode: "globalpass_browser_close_failed",
        stage: `${stage}-close`,
        challengeAttempts: 1,
      });
      expect(result.records.filter((record) => record.type === "logout")).toEqual([
        { type: "logout", failed: false },
      ]);
    },
  );
  test.each([399, 400, 599, 600, 999])(
    "only 400-599 HTTP status is retained (status=%s)",
    async (status) => {
      const result = await run({ httpStatus: status, failureStage: "statement-read" });
      const error = result.records.at(-1);
      expect(error).toMatchObject({
        type: "error",
        stage: "statement-read",
        errorCode: "globalpass_statement_read_failed",
      });
      if (status >= 400 && status <= 599) expect(error.lastHttpStatus).toBe(status);
      else expect(error).not.toHaveProperty("lastHttpStatus");
    },
  );
  test.each([undefined, null, "private-value", 17, { token: "private-token" }])(
    "a thrown non-Error remains a failed acquisition (%p)",
    async (value) => {
      const result = await run({ failureStage: "activity-open", failureValue: value });
      expect(result.records).toEqual([
        {
          type: "error",
          operation: "browser-collection",
          errorType: "UnknownError",
          errorCode: "globalpass_activity_open_failed",
          stage: "activity-open",
          challengeAttempts: 1,
        },
      ]);
      expect(result.closed).toEqual(["browser", "relay"]);
    },
  );
  test.each([
    ["a custom name", Object.assign(new Error("private-text"), { name: "PrivatePageScriptName" })],
    [
      "a throwing name getter",
      Object.defineProperty(new Error("private-text"), "name", {
        get() {
          throw new Error("private-getter");
        },
      }),
    ],
  ])("an error with %s is sent as UnknownError", async (_label, value) => {
    const result = await run({ failureStage: "activity-open", failureValue: value });
    expect(result.records).toEqual([
      {
        type: "error",
        operation: "browser-collection",
        errorType: "UnknownError",
        errorCode: "globalpass_activity_open_failed",
        stage: "activity-open",
        challengeAttempts: 1,
      },
    ]);
    expect(result.closed).toEqual(["browser", "relay"]);
  });
  test("a failed provider logout remains an auxiliary flag after complete collection", async () => {
    const result = await run({ logoutFailed: true });
    expect(result.records.map((record) => record.type)).toEqual(["metadata", "artifact", "logout"]);
    expect(result.records.at(-1)).toEqual({ type: "logout", failed: true });
    expect(result.closed).toEqual(["browser", "relay"]);
  });
  test.each([undefined, null])(
    "a teardown throwing %p after success still emits an error record",
    async (value) => {
      const result = await run({ browserCloseError: value });
      expect(result.closed).toEqual(["browser", "relay"]);
      expect(result.records.at(-1)).toMatchObject({
        type: "error",
        errorType: "UnknownError",
        errorCode: "globalpass_browser_close_failed",
        stage: "browser-close",
        challengeAttempts: 1,
      });
    },
  );
  test.each([undefined, null])(
    "a first teardown throwing %p is not replaced by a later error",
    async (value) => {
      const result = await run({
        browserCloseError: value,
        relayCloseError: new TypeError("private-later-error"),
      });
      expect(result.closed).toEqual(["browser", "relay"]);
      expect(result.records.at(-1)).toMatchObject({
        type: "error",
        errorType: "UnknownError",
        errorCode: "globalpass_browser_close_failed",
        stage: "browser-close",
      });
    },
  );
});
