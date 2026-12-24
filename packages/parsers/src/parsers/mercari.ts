import { readMercariSalesHistory } from "../../../domain/src/mercari.ts";
import type { ArtifactMeta, Parser, TransactionObservation } from "../types.ts";
import { containerScopeKey, COVERAGE_POLICY_VERSION } from "./coverage.ts";
import { decimalToMinorUnits, decodeUtf8, unitScopeAdmitted } from "./util.ts";

function accepts(a: ArtifactMeta) {
  return (
    a.sourceId === "mercari-family" &&
    a.dataset === "sales-history" &&
    a.mime === "application/json"
  );
}

export const mercariSalesHistory: Parser = {
  name: "mercari-sales-history",
  version: "1.0.0",
  accepts,
  parse(bytes, a) {
    if (
      !accepts(a) ||
      bytes.length > 128 * 1024 ||
      a.url !== null ||
      a.fetchUnitKey !== "sales-history" ||
      a.artifactKey !== "sales-history.json" ||
      a.runWindow != null ||
      a.period != null ||
      (a.statementState != null && a.statementState !== "unknown") ||
      a.runStatus === "failed" ||
      ((a.runStatus !== "success" || a.runFailureCount !== 0) && !unitScopeAdmitted(a))
    )
      throw new Error("mercari_sales_unit_ineligible");
    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("mercari_sales_json_invalid");
    }
    const { pages, selectedYear } = readMercariSalesHistory(value);
    // The displayed day is a day in Japan (UTC+9). A sale can't be completed
    // after its capture.
    const captureDay = new Date(Date.parse(a.fetchedAt) + 9 * 3_600_000).toISOString().slice(0, 10);
    if (pages.some((rows) => rows.some((row) => row.purchaseCompletionDay > captureDay)))
      throw new Error("mercari_sales_history_unsupported");
    const observations = pages.flatMap((rows, page) =>
      rows.map((row, index): TransactionObservation => {
        const { token, profitYen, ...details } = row;
        const amountMinor = decimalToMinorUnits(profitYen, "JPY");
        return {
          kind: "transaction",
          sourceAccount: "mercari:member:sales",
          externalId: token,
          status: "reported-sale",
          amountText: profitYen,
          amountScale: 0,
          currency: "JPY",
          ...(amountMinor === undefined ? {} : { amountMinor }),
          asOf: row.purchaseCompletionDay,
          observedAt: a.fetchedAt,
          rawLocator: "json:$.pages[" + page + "].rows[" + index + "]",
          extra: {
            _kogane: {
              identityOrigin: "collector-fingerprint",
              amountBasis: "displayed-sale-profit",
              dateBasis: "purchase-completion-day",
              selectedYear,
              ...details,
            },
          },
        };
      }),
    );
    const scopeKey = containerScopeKey(a);
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        {
          claimId: "window:" + scopeKey,
          scopeKey,
          mode: "window",
          completeness: "unknown",
          membershipComplete: false,
          observedCount: observations.length,
          expectedCount: null,
          evidenceRefs: pages.map((_, i) => "json:$.pages[" + i + "]"),
          policyVersion: COVERAGE_POLICY_VERSION,
          failureCause: null,
          absenceMeaning: "not-applicable",
        },
      ],
    };
  },
};
