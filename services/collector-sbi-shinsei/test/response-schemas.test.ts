import { describe, expect, test } from "bun:test";
import { UnknownResponseShapeError } from "../src/errors";
import { validateKnownResponse } from "../src/response-schemas";
import { rotateCsrfTokenIfPresent } from "../src/transport";
import type { ResponseSchemaId } from "../src/types";

const fixturePath = `${import.meta.dir}/fixtures/core-responses.json`;

const CASES = [
  ["securityConnect", "sbi-shinsei-security-connect-v1"],
  ["validateToken", "sbi-shinsei-validate-token-v1"],
  ["topBalances", "sbi-shinsei-top-balances-v1"],
  ["balanceSummary", "sbi-shinsei-balance-summary-v1"],
  ["exchangeRate", "sbi-shinsei-exchange-rate-v1"],
  ["yenDeposit", "sbi-shinsei-yen-deposit-account-v1"],
] as const satisfies readonly (readonly [string, ResponseSchemaId])[];

describe("SBI Shinsei captured response schemas", () => {
  for (const [fixtureName, schema] of CASES) {
    test(`accepts sanitized ${fixtureName}`, async () => {
      const fixtures = (await Bun.file(fixturePath).json()) as Record<string, unknown>;
      expect(validateKnownResponse(schema, fixtures[fixtureName])).toBeDefined();
    });
  }

  test("still accepts the earlier summary without the observed deposit fields", async () => {
    const fixtures = await Bun.file(fixturePath).json();
    delete fixtures.balanceSummary.responseParam.summary.responseParam.hyperDepositBalance;
    delete fixtures.balanceSummary.responseParam.summary.responseParam.yenDepositBalance;
    expect(
      validateKnownResponse("sbi-shinsei-balance-summary-v1", fixtures.balanceSummary),
    ).toBeDefined();
  });

  test.each(["hyperDepositBalance", "yenDepositBalance", "unexpected"])(
    "rejects an unobserved nested summary shape at %s",
    async (field) => {
      const fixtures = await Bun.file(fixturePath).json();
      fixtures.balanceSummary.responseParam.summary.responseParam[field] = { amount: "1" };
      expect(() =>
        validateKnownResponse("sbi-shinsei-balance-summary-v1", fixtures.balanceSummary),
      ).toThrow(UnknownResponseShapeError);
    },
  );

  // A contract row was never seen; refusing it would cost the run its balances.
  test("accepts a contract row in the yen deposit lists, but no other shape", async () => {
    const { yenDeposit } = await Bun.file(fixturePath).json();
    const validate = () => validateKnownResponse("sbi-shinsei-yen-deposit-account-v1", yenDeposit);
    yenDeposit.responseParam.tdDetails = [{ synthetic: { nested: "1" } }];
    yenDeposit.responseParam.sdDetails = [{ synthetic: "1" }];
    expect(validate()).toBe(yenDeposit);
    for (const field of ["tdDetails", "sdDetails"]) {
      yenDeposit.responseParam[field] = {};
      expect(validate).toThrow(UnknownResponseShapeError);
      yenDeposit.responseParam[field] = [];
    }
    yenDeposit.responseParam.loanDetails = [{ synthetic: "1" }];
    expect(validate).toThrow(UnknownResponseShapeError);
  });

  test("rejects an unknown field before data is stored", async () => {
    const fixtures = (await Bun.file(fixturePath).json()) as Record<string, unknown>;
    const source = fixtures.topBalances;
    if (typeof source !== "object" || source === null || Array.isArray(source)) {
      throw new Error("fixture is not an object");
    }
    const changed = { ...source, unexpected: true };
    expect(() => validateKnownResponse("sbi-shinsei-top-balances-v1", changed)).toThrow(
      UnknownResponseShapeError,
    );
  });

  test("unknown schemas are always rejected", () => {
    expect(() => validateKnownResponse("unknown", {})).toThrow(UnknownResponseShapeError);
  });

  test("rotates an optional newToken from any known root header", async () => {
    const fixtures = (await Bun.file(fixturePath).json()) as Record<string, unknown>;
    const source = structuredClone(fixtures.topBalances);
    if (typeof source !== "object" || source === null || Array.isArray(source)) {
      throw new Error("fixture is not an object");
    }
    const header = (source as Record<string, unknown>).header;
    if (typeof header !== "object" || header === null || Array.isArray(header)) {
      throw new Error("fixture header is not an object");
    }
    (header as Record<string, unknown>).newToken = "synthetic-rotated-token";
    const validated = validateKnownResponse("sbi-shinsei-top-balances-v1", source);
    const rotations: string[] = [];
    rotateCsrfTokenIfPresent(
      {
        getAuthorization: () => "synthetic-authorization",
        getCsrfToken: () => "synthetic-old-token",
        rotateCsrfToken: (token) => rotations.push(token),
      },
      validated,
    );
    expect(rotations).toEqual(["synthetic-rotated-token"]);
  });
});
