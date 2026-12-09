import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  closedErrorName,
  closedErrorType,
  createDiagnostics,
  safeErrorDetails,
  safeShape,
  withDiagnosticShape,
} from "../src/index";

const runId = "00000000-0000-4000-8000-000000000001";
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});
const restores: Array<() => void> = [];
function capture() {
  const records: Array<Record<string, unknown>> = [];
  for (const method of ["log", "error"] as const) {
    const spy = spyOn(console, method).mockImplementation((value) =>
      records.push(JSON.parse(String(value))),
    );
    restores.push(() => spy.mockRestore());
  }
  return records;
}

describe("safe collector diagnostics", () => {
  test("unfiltered cash-flow failures retain their closed stage without provider data", async () => {
    const records = capture();
    for (const stage of ["gateway-cashflows-all-recent", "gateway-cashflows-all-historical"]) {
      await expect(
        createDiagnostics("sbi-vc-trade", runId).step(stage, async () => {
          throw new Error("collector_http_503");
        }),
      ).rejects.toThrow("collector_http_503");
      expect(records.at(-1)).toMatchObject({
        stage,
        outcome: "failed",
        category: "http",
        httpStatus: 503,
      });
    }
  });
  test("a GLOBAL PASS step code names its category instead of unknown", () => {
    const failure = (code: string, name = "Error") =>
      safeErrorDetails(Object.assign(new Error(code), { name, code }));
    expect(failure("globalpass_challenge_timeout", "TimeoutError")).toEqual({
      category: "challenge",
      errorType: "TimeoutError",
      code: "globalpass_challenge_timeout",
    });
    expect(failure("globalpass_login_rejected")).toMatchObject({
      category: "authentication",
      code: "globalpass_login_rejected",
    });
    expect(failure("globalpass_browser_launch_failed")).toMatchObject({ category: "runtime" });
    // The step-less code stays honest: nothing is known about it.
    expect(failure("browser_collection_failed")).toEqual({
      category: "unknown",
      errorType: "Error",
    });
  });
  test("a failed run's terminal line carries no error fields", () => {
    const records = capture();
    createDiagnostics("prestia-globalpass", runId).finish("failed");
    expect(records[0]).toMatchObject({ stage: "terminal", outcome: "failed" });
    expect(records[0]).not.toHaveProperty("errorType");
    expect(records[0]).not.toHaveProperty("category");
  });
  test("keeps only bounded operational metadata from a sensitive exception", async () => {
    const records = capture();
    const error = Object.assign(
      new Error("https://provider.invalid/account?token=secret-body user@example.test 123456789"),
      {
        name: "private-user-id",
        code: "private-secret",
        httpStatus: 503,
        cause: { cookie: "secret" },
      },
    );
    const diagnostic = createDiagnostics("vpass", runId);
    await expect(
      diagnostic.step("statement-collection", () => {
        throw error;
      }),
    ).rejects.toBe(error);
    diagnostic.finish("partial");
    expect(records.map((record) => record.outcome)).toEqual(["started", "failed", "partial"]);
    expect(records[1]).toMatchObject({
      runId,
      source: "vpass",
      stage: "statement-collection",
      category: "http",
      httpStatus: 503,
      errorType: "UnknownError",
    });
    expect(JSON.stringify(records)).not.toMatch(
      /secret|provider|user@|123456789|private|stack|cause/u,
    );
  });

  test("classifies only known codes and numeric statuses", () => {
    expect(safeErrorDetails(new Error("collector_http_429"))).toMatchObject({
      category: "http",
      httpStatus: 429,
    });
    expect(safeErrorDetails(new Error("payment 500 for user@example.test"))).toEqual({
      category: "unknown",
      errorType: "Error",
    });
    expect(safeErrorDetails(Object.assign(new Error("x"), { httpStatus: 900 }))).not.toHaveProperty(
      "httpStatus",
    );
    expect(
      safeErrorDetails(new Error("Missing Worker secret: JRE_ID_CREDENTIAL_JSON")),
    ).toMatchObject({ category: "configuration" });
    expect(safeErrorDetails(new Error("history_session_expired"))).toMatchObject({
      category: "authentication",
      code: "history_session_expired",
    });
    expect(
      safeErrorDetails(
        Object.assign(new Error("html with secrets"), {
          name: "StopConditionError",
          code: "collect-credit-export",
        }),
      ),
    ).toMatchObject({ category: "response", code: "collect-credit-export" });
  });

  test("keeps the GLOBAL PASS sanitizer's closed code and nothing else", () => {
    for (const code of [
      "globalpass_html_contract_invalid",
      "globalpass_html_redaction_failed",
      "globalpass_html_shape_unreviewed",
      "globalpass_html_utf8_invalid",
    ]) {
      const error = Object.assign(new Error(code), { name: "GlobalPassSanitizerError", code });
      expect(safeErrorDetails(error)).toEqual({
        category: "response",
        errorType: "GlobalPassSanitizerError",
        code,
      });
    }
    // A code outside the list is not echoed, even under the sanitizer's name.
    expect(
      safeErrorDetails(
        Object.assign(new Error("globalpass_html_private"), {
          name: "GlobalPassSanitizerError",
          code: "globalpass_html_private",
        }),
      ),
    ).toEqual({ category: "unknown", errorType: "GlobalPassSanitizerError" });
  });

  test("rejects unrecognized source, stage and correlation values", () => {
    const records = capture();
    createDiagnostics("secret-source", "user@example.test").failure("secret-stage", "private-body");
    expect(records[0]).toMatchObject({ source: "unknown", stage: "unknown", runId: "unknown" });
    expect(JSON.stringify(records)).not.toMatch(/secret|example|private/u);
  });

  test("keeps the shared-persist stage a collector reports its terminal write failure under", () => {
    // services/collector-vpass reports a failed shared DATA write as
    // `diagnostic.failure("shared-persist", ...)`; an unlisted stage would
    // read as `unknown` and hide that the provider collection had succeeded.
    const records = capture();
    createDiagnostics("vpass", runId).failure(
      "shared-persist",
      new Error("shared_persist_incomplete"),
    );
    expect(records[0]).toMatchObject({ source: "vpass", stage: "shared-persist" });
  });

  test("keeps the Mobile Suica login stages, so a timeout names the wait that stopped", async () => {
    // services/collector-mobile-suica runs each part of its browser login as
    // its own step; an unlisted stage would read as `unknown`.
    const stages = [
      "browser-launch",
      "login-page-open",
      "passkey-form",
      "passkey-challenge",
      "passkey-assertion",
      "login-return",
      "history-page-open",
    ];
    for (const stage of stages) {
      const records = capture();
      const timeout = Object.assign(new Error("Waiting failed: 45000ms exceeded"), {
        name: "TimeoutError",
      });
      await expect(
        createDiagnostics("mobile-suica", runId).step(stage, () => Promise.reject(timeout)),
      ).rejects.toBe(timeout);
      expect(records.at(-1)).toMatchObject({
        source: "mobile-suica",
        stage,
        outcome: "failed",
        errorType: "TimeoutError",
      });
    }
  });

  test("exception accessors and proxies cannot replace the original failure", async () => {
    capture();
    for (const key of ["name", "message", "httpStatus", "status", "code"]) {
      const error = Object.defineProperty(new Error("private-body"), key, {
        get() {
          throw new Error("accessor-secret");
        },
      });
      expect(safeErrorDetails(error)).toEqual({ category: "unknown", errorType: "UnknownError" });
      await expect(
        createDiagnostics("vpass", runId).step("session-open", () => {
          throw error;
        }),
      ).rejects.toBe(error);
    }
    const error = new Proxy(new Error("body"), {
      getPrototypeOf() {
        throw new Error("proxy-secret");
      },
    });
    expect(safeErrorDetails(error)).toEqual({ category: "unknown", errorType: "UnknownError" });
  });

  test("a broken logging sink changes neither values nor thrown errors", async () => {
    for (const method of ["log", "error"] as const) {
      const spy = spyOn(console, method).mockImplementation(() => {
        throw new Error("logging unavailable");
      });
      restores.push(() => spy.mockRestore());
    }
    const diagnostic = createDiagnostics("mobile-suica", runId);
    expect(await diagnostic.step("history-collection", () => 42)).toBe(42);
    const error = new Error("original-provider-failure");
    await expect(
      diagnostic.step("history-collection", () => {
        throw error;
      }),
    ).rejects.toBe(error);
    diagnostic.finish("failed");
  });
});

describe("a failure's shape keeps closed codes, booleans and counts only", () => {
  test("drops text, negative or fractional numbers, unknown strings and deep nesting", () => {
    expect(
      safeShape({
        expectation: "forbidden_token",
        summarized: true,
        byteMagnitude: 5,
        merchant: "SYNTHETIC MERCHANT",
        amount: -12,
        ratio: 0.5,
        "bad key": 1,
        elements: { table: 1, label: "private-text", deeper: { tr: 2 } },
        list: [1, 2],
      }),
    ).toEqual({
      expectation: "forbidden_token",
      summarized: true,
      byteMagnitude: 5,
      elements: { table: 1 },
    });
    // A key outside the closed key list is dropped even with a safe value.
    expect(safeShape({ SYNTHETICMERCHANT: 1, elements: { SYNTHETICLABEL: true } })).toBeUndefined();
    expect(safeShape("private-text")).toBeUndefined();
    expect(safeShape({ text: "private-text" })).toBeUndefined();
  });

  test("the diagnostic line carries the kept shape on a failure only", () => {
    const records = capture();
    const diagnostic = createDiagnostics("prestia-globalpass", runId);
    const error = Object.assign(new Error("globalpass_html_contract_invalid"), {
      name: "GlobalPassSanitizerError",
      code: "globalpass_html_contract_invalid",
    });
    diagnostic.failure("artifact-write", error, {
      shape: { expectation: "credential_field", element: "input", note: "private-text" },
    });
    diagnostic.failure("artifact-write", error);
    expect(records[0]).toMatchObject({
      stage: "artifact-write",
      code: "globalpass_html_contract_invalid",
      shape: { expectation: "credential_field", element: "input" },
    });
    expect(records[1]).not.toHaveProperty("shape");
    expect(JSON.stringify(records)).not.toContain("private-text");
  });
});

// A thrown value's name is whatever its thrower chose (a provider page script
// included), so stored records and logs carry it only as a closed code.
describe("closed error types", () => {
  const throwingName = Object.defineProperty(new Error("private-message"), "name", {
    get() {
      throw new Error("private-getter");
    },
  });
  test.each([
    ["a runtime name", new TypeError("private-message"), "TypeError"],
    [
      "a custom name",
      Object.assign(new Error("x"), { name: "PrivateProviderName" }),
      "UnknownError",
    ],
    ["a name that is not a string", Object.assign(new Error("x"), { name: 17 }), "UnknownError"],
    ["a thrown string", "private-provider-text", "UnknownError"],
    ["a thrown object with a name", { name: "TypeError" }, "UnknownError"],
    ["undefined", undefined, "UnknownError"],
    ["a throwing name getter", throwingName, "UnknownError"],
  ])("%s reads as a closed code", (_label, error, expected) => {
    expect(closedErrorType(error)).toBe(expected);
  });
  test("a collector's own names are admitted only when it lists them", () => {
    const own = Object.assign(new Error("x"), { name: "CollectionContractError" });
    expect(closedErrorType(own)).toBe("UnknownError");
    expect(closedErrorType(own, ["CollectionContractError"])).toBe("CollectionContractError");
    expect(closedErrorType(throwingName, ["CollectionContractError"])).toBe("UnknownError");
  });
  test("a name received from another process is checked the same way", () => {
    expect(closedErrorName("TimeoutError")).toBe("TimeoutError");
    expect(closedErrorName("PrivateProviderName")).toBe("UnknownError");
    expect(closedErrorName(undefined)).toBe("UnknownError");
    expect(closedErrorName("Own", ["Own"])).toBe("Own");
  });
  test("the diagnostics line reads the same closed code", () => {
    expect(safeErrorDetails(throwingName)).toEqual({
      category: "unknown",
      errorType: "UnknownError",
    });
  });
});

describe("a failing step's error may carry a closed shape", () => {
  test("the step line keeps only what safeShape allows, and the error is rethrown", async () => {
    const records = capture();
    const diagnostic = createDiagnostics("mobile-suica", runId);
    const timeout = Object.assign(new Error("private-text"), { name: "TimeoutError" });
    const error = withDiagnosticShape(timeout, {
      assertionResult: "other-code",
      pageOrigin: "jre-id",
      pagePath: "other",
      dialogs: 1,
      visibleInputs: 2,
      oneTimeCodeInput: true,
      title: "private-text",
      pageUrl: "https://example.invalid/private-text",
    });
    await expect(
      diagnostic.step("login-return", () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(records.at(-1)).toMatchObject({
      stage: "login-return",
      outcome: "failed",
      category: "timeout",
      errorType: "TimeoutError",
      shape: {
        assertionResult: "other-code",
        pageOrigin: "jre-id",
        pagePath: "other",
        dialogs: 1,
        visibleInputs: 2,
        oneTimeCodeInput: true,
      },
    });
    expect(JSON.stringify(records)).not.toContain("private-text");
  });

  test("an error without a shape, a primitive and a frozen error log no shape", async () => {
    const records = capture();
    const diagnostic = createDiagnostics("mobile-suica", runId);
    const frozen = Object.freeze(new Error("x"));
    expect(withDiagnosticShape(frozen, { dialogs: 1 })).toBe(frozen);
    expect(withDiagnosticShape("text", { dialogs: 1 })).toBe("text");
    for (const thrown of [new Error("x"), "text", frozen]) {
      await diagnostic
        .step("login-return", () => {
          throw thrown;
        })
        .catch(() => undefined);
    }
    const failed = records.filter((entry) => entry.outcome === "failed");
    expect(failed).toHaveLength(3);
    for (const record of failed) expect(record).not.toHaveProperty("shape");
  });
});
