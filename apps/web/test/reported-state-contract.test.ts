// The wire contract of `GET /api/v2/reported-state` against answers the query
// itself produces (packages/application/test/reported-state-world.ts): a
// valid answer passes, and an answer that adds a total, claims complete
// liabilities or computes net assets is refused rather than displayed.
import { describe, expect, test } from "bun:test";
import {
  reportedStateBody,
  reportedStateWorld,
} from "../../../packages/application/test/reported-state-world.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import {
  validApiCapabilities,
  validApiResponse,
} from "../../../packages/observation-shared/src/api-validation.ts";
import { validReportedState } from "../../../packages/observation-shared/src/reported-state-contract.ts";
import { clientFeatures } from "../src/capabilities.ts";
import { tokyoToday } from "../src/reported-state-api.ts";
import { matchRoute } from "../src/router.tsx";

const PATH = "/api/v2/reported-state";

describe("reported state HTTP contract", () => {
  test("the query's answers are valid on every date", async () => {
    const store = reportedStateWorld();
    for (const date of ["2026-09-01", "2026-09-08", "2026-09-10", "2026-09-26"]) {
      const body = await reportedStateBody(store, date);
      expect(validApiResponse(PATH, body)).toBe(true);
    }
    const body = await reportedStateBody(store, "2026-09-10");
    expect(body.accounts.length).toBeGreaterThan(0);
    expect(body.payables.length).toBeGreaterThan(0);
  });

  test("a figure the contract does not name is refused", async () => {
    const body = await reportedStateBody(reportedStateWorld(), "2026-09-10");
    const mutate = (change: (copy: Record<string, any>) => void): boolean => {
      const copy = structuredClone(body) as Record<string, any>;
      change(copy);
      return validReportedState(copy);
    };
    expect(mutate(() => {})).toBe(true);
    expect(mutate((copy) => (copy["total"] = "80000"))).toBe(false);
    // The known net must be the rule's own result for the rows listed.
    expect(body.knownNet).toMatchObject({ reasonCode: null, deposits: [{}], bills: [{}] });
    expect(mutate((copy) => (copy["knownNet"]["net"] = copy["knownNet"]["depositsTotal"]))).toBe(
      false,
    );
    expect(mutate((copy) => (copy["knownNet"]["deposits"] = []))).toBe(false);
    expect(mutate((copy) => (copy["knownNet"]["notCounted"] = []))).toBe(false);
    expect(mutate((copy) => (copy["knownNet"]["netWorth"] = "1"))).toBe(false);
    expect(mutate((copy) => delete copy["knownNet"])).toBe(false);
    expect(mutate((copy) => (copy["accounts"][0]["subtotal"] = "1"))).toBe(false);
    expect(mutate((copy) => (copy["coverage"]["liabilitiesCoverage"] = "complete"))).toBe(false);
    expect(mutate((copy) => (copy["coverage"]["netAssets"] = "80000"))).toBe(false);
    expect(mutate((copy) => (copy["coverage"]["liabilitiesMissing"] = []))).toBe(false);
    expect(mutate((copy) => (copy["payables"][0]["status"] = "paid"))).toBe(false);
    expect(mutate((copy) => (copy["accounts"][0]["snapshots"] = []))).toBe(false);
    expect(mutate((copy) => (copy["accounts"][0]["snapshots"][0]["freshness"] = "fresh"))).toBe(
      false,
    );
    expect(mutate((copy) => delete copy["coverage"])).toBe(false);
    // The manifest pins the body's filters and each row's identity (INV09).
    expect(mutate((copy) => (copy["manifest"]["filters"]["account"] = "acct-sbi"))).toBe(false);
    expect(mutate((copy) => delete copy["manifest"]["rows"])).toBe(false);
    expect(mutate((copy) => (copy["manifest"]["rows"][0][2] = "guessed"))).toBe(false);
    expect(mutate((copy) => copy["manifest"]["policies"].pop())).toBe(false);
    expect(mutate((copy) => (copy["manifest"]["statementAccounts"][0] = ["balance:1"]))).toBe(
      false,
    );
  });

  test("the left-out statements are counts by closed reason, named as a gap exactly when present", async () => {
    const body = await reportedStateBody(reportedStateWorld(), "2026-09-10");
    expect(body.coverage.statementsBeforeWindow).toEqual([
      { sourceId: "vpass", reasonCode: "due_before_window", count: 1 },
      {
        sourceId: "vpass",
        reasonCode: "undated_captured_before_window",
        count: 1,
      },
    ]);
    expect(body.coverage.liabilitiesMissing).toContain("statements_before_window");
    const mutate = (change: (coverage: Record<string, any>) => void): boolean => {
      const copy = structuredClone(body) as Record<string, any>;
      change(copy["coverage"]);
      return validReportedState(copy);
    };
    expect(mutate(() => {})).toBe(true);
    expect(mutate((coverage) => delete coverage["statementsBeforeWindow"])).toBe(false);
    expect(mutate((coverage) => (coverage["statementsBeforeWindow"][0]["count"] = 0))).toBe(false);
    expect(mutate((coverage) => (coverage["statementsBeforeWindow"][0]["count"] = 1.5))).toBe(
      false,
    );
    expect(
      mutate((coverage) => (coverage["statementsBeforeWindow"][0]["reasonCode"] = "old")),
    ).toBe(false);
    // An amount is not part of the count.
    expect(mutate((coverage) => (coverage["statementsBeforeWindow"][0]["amount"] = "20000"))).toBe(
      false,
    );
    // Counted but not named, or named but not counted, is refused.
    expect(
      mutate(
        (coverage) =>
          (coverage["liabilitiesMissing"] = coverage["liabilitiesMissing"].filter(
            (gap: string) => gap !== "statements_before_window",
          )),
      ),
    ).toBe(false);
    expect(mutate((coverage) => (coverage["statementsBeforeWindow"] = []))).toBe(false);
    // One entry per source and reason.
    expect(
      mutate((coverage) =>
        coverage["statementsBeforeWindow"].push({
          ...coverage["statementsBeforeWindow"][0],
        }),
      ),
    ).toBe(false);
  });

  test("the manifest records the left-out counts per source, account and reason, and they add up to the coverage", async () => {
    const body = await reportedStateBody(reportedStateWorld(), "2026-09-10");
    expect(body.manifest.statementsBeforeWindow).toEqual([
      { sourceId: "vpass", accountId: null, reasonCode: "due_before_window", count: 1 },
      {
        sourceId: "vpass",
        accountId: null,
        reasonCode: "undated_captured_before_window",
        count: 1,
      },
    ]);
    const mutate = (change: (copy: Record<string, any>) => void): boolean => {
      const copy = structuredClone(body) as Record<string, any>;
      change(copy);
      return validReportedState(copy);
    };
    const first = (copy: Record<string, any>): Record<string, any> =>
      copy["manifest"]["statementsBeforeWindow"][0];
    expect(mutate(() => {})).toBe(true);
    expect(mutate((copy) => delete copy["manifest"]["statementsBeforeWindow"])).toBe(false);
    expect(mutate((copy) => (first(copy)["count"] = 0))).toBe(false);
    expect(mutate((copy) => (first(copy)["accountId"] = ""))).toBe(false);
    expect(mutate((copy) => (first(copy)["reasonCode"] = "old"))).toBe(false);
    expect(mutate((copy) => (first(copy)["amount"] = "20000"))).toBe(false);
    // One entry per source, account and reason.
    expect(
      mutate((copy) => copy["manifest"]["statementsBeforeWindow"].push({ ...first(copy) })),
    ).toBe(false);
    // A count the coverage shows and the manifest does not record, or the reverse, is refused.
    expect(mutate((copy) => (first(copy)["count"] = 2))).toBe(false);
    expect(mutate((copy) => (copy["coverage"]["statementsBeforeWindow"][0]["count"] = 2))).toBe(
      false,
    );
    expect(mutate((copy) => (copy["manifest"]["statementsBeforeWindow"] = []))).toBe(false);
    // Split across two accounts, the same counts still add up.
    expect(
      mutate((copy) => {
        first(copy)["accountId"] = "acct-card";
        copy["manifest"]["statementsBeforeWindow"].unshift({
          sourceId: "vpass",
          accountId: null,
          reasonCode: "due_before_window",
          count: 1,
        });
        copy["coverage"]["statementsBeforeWindow"][0]["count"] = 2;
      }),
    ).toBe(true);
  });

  test("the capability, the feature and the route", () => {
    expect(
      validApiCapabilities({
        ...CENTRAL_STORE_CAPABILITIES,
        reportedStateOnDate: true,
      }),
    ).toBe(true);
    expect(clientFeatures(CENTRAL_STORE_CAPABILITIES).reportedStateOnDate).toBe(false);
    expect(
      clientFeatures({
        ...CENTRAL_STORE_CAPABILITIES,
        reportedStateOnDate: true,
      }).reportedStateOnDate,
    ).toBe(true);
    expect(matchRoute("/state")).toEqual({ name: "reportedState" });
    expect(matchRoute("/state/2026-09-10")).toEqual({
      name: "notFound",
      path: "/state/2026-09-10",
    });
  });

  test("today is asked in Asia/Tokyo", () => {
    // 23:30 UTC on 9/9 is 08:30 on 9/10 in Tokyo.
    expect(tokyoToday(Date.parse("2026-09-09T23:30:00Z"))).toBe("2026-09-10");
    expect(tokyoToday(Date.parse("2026-09-10T14:59:59Z"))).toBe("2026-09-10");
    expect(tokyoToday(Date.parse("2026-09-10T15:00:00Z"))).toBe("2026-09-11");
  });
});
