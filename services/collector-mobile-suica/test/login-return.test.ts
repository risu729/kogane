import { describe, expect, test } from "bun:test";
import { safeErrorDetails, safeShape } from "../../../packages/collector-diagnostics/src/index";
import {
  assertionResultClass,
  loginReturnShape,
  TermsAgreementRequiredError,
} from "../src/login-return";

describe("the passkey assertion's resultCode becomes a closed class", () => {
  test.each([
    ["CO-SC0001", "success-code"],
    ["CO-SC0002", "success-code"],
    ["CO-AT5000", "other-code"],
    ["private-text", "other-code"],
    ["missing", "missing"],
    ["unavailable", "unavailable"],
  ] as const)("%s reads %s", (code, expected) => {
    expect(assertionResultClass(code)).toBe(expected);
  });
});

describe("login-return names where the page stopped in closed classes and counts", () => {
  const counts = {
    visibleInputs: 1,
    visibleButtons: 2,
    idInput: false,
    oneTimeCodeInput: true,
  };
  function page(url: string, evaluate: () => Promise<unknown>) {
    return { url: () => url, evaluate } as unknown as Parameters<typeof loginReturnShape>[0];
  }

  test.each([
    ["https://id.jreast.co.jp/idcs/contents/login", "jre-id", "login"],
    ["https://id.jreast.co.jp/idcs/private-text?x=private-text", "jre-id", "other"],
    ["https://www.mobilesuica.com/private-text", "mobilesuica", "other"],
    ["https://example.invalid/private-text", "other", "other"],
    ["about:blank", "blank", "unknown"],
    ["not a url", "unknown", "unknown"],
  ])("%s reads %s / %s", async (url, pageOrigin, pagePath) => {
    const shape = await loginReturnShape(
      page(url, async () => counts),
      "success-code",
      1,
    );
    expect(shape).toEqual({
      assertionResult: "success-code",
      dialogs: 1,
      pageOrigin,
      pagePath,
      ...counts,
    });
    expect(JSON.stringify(shape)).not.toContain("private-text");
    // Every value the shape can hold survives the log filter unchanged.
    expect(safeShape(shape)).toEqual(shape);
  });

  test("a page whose scripts do not answer still names its location", async () => {
    const started = Date.now();
    const shape = await loginReturnShape(
      page("https://id.jreast.co.jp/idcs/contents/login", () => new Promise(() => undefined)),
      "other-code",
      0,
    );
    expect(shape).toEqual({
      assertionResult: "other-code",
      dialogs: 0,
      pageOrigin: "jre-id",
      pagePath: "login",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    const failed = await loginReturnShape(
      page("https://id.jreast.co.jp/idcs/contents/login", () => Promise.reject(new Error("x"))),
      "missing",
      0,
    );
    expect(failed).not.toHaveProperty("visibleInputs");
  });

  test("a page whose URL cannot be read still yields a shape", async () => {
    const throwing = {
      url: () => {
        throw new Error("private-text");
      },
      evaluate: async () => counts,
    } as unknown as Parameters<typeof loginReturnShape>[0];
    const shape = await loginReturnShape(throwing, "success-code", 0);
    expect(shape).toMatchObject({ pageOrigin: "unknown", pagePath: "unknown" });
    expect(safeShape(shape)).toEqual(shape);
  });
});

test("the terms wait logs as a closed owner-action code", () => {
  expect(safeErrorDetails(new TermsAgreementRequiredError())).toEqual({
    category: "authentication",
    errorType: "HumanRequiredError",
    code: "manual_agreement_required",
  });
});
