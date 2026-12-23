import { readDPointBalance, readDPointHistory } from "../../../domain/src/d-point.ts";
import type { ArtifactMeta, BalanceObservation, Parser, TransactionObservation } from "../types.ts";
import { containerClaim, containerScopeKey, COVERAGE_POLICY_VERSION } from "./coverage.ts";
import { decodeUtf8, unitScopeAdmitted } from "./util.ts";

const MEMBER = "d-point:member";
const INSTRUMENT = "D_POINT";
const accepts = (a: ArtifactMeta, dataset: string) =>
  a.sourceId === "d-point" && a.dataset === dataset && a.mime === "application/json";

function projection(bytes: Uint8Array, a: ArtifactMeta, month: string | null): unknown {
  if (
    !accepts(a, month === null ? "balance" : "history") ||
    a.url !== null ||
    bytes.length > 1024 * 1024 ||
    a.fetchUnitKey !== (month === null ? "balance" : "history:" + month) ||
    a.artifactKey !== (month === null ? "balance.json" : "history/" + month + ".json") ||
    (a.period != null && a.period !== month) ||
    (a.statementState != null && a.statementState !== "unknown") ||
    a.runStatus === "failed" ||
    ((a.runStatus !== "success" || a.runFailureCount !== 0) && !unitScopeAdmitted(a))
  )
    throw new Error("d_point_unit_ineligible");
  try {
    return JSON.parse(decodeUtf8(bytes));
  } catch {
    throw new Error("d_point_json_invalid");
  }
}

export const dPointBalance: Parser = {
  name: "d-point-balance",
  version: "1.0.0",
  accepts: (a) => accepts(a, "balance"),
  parse(bytes, a) {
    const { total, limited, regularRemainder, oneYearExpiry } = readDPointBalance(
      projection(bytes, a, null),
    );
    const balance = (
      slot: string,
      metric: string,
      amountText: string,
      rawLocator: string,
      details: Record<string, unknown>,
    ): BalanceObservation => ({
      kind: "balance",
      sourceAccount: MEMBER + ":" + slot,
      metric,
      amountText,
      amountScale: 0,
      instrument: INSTRUMENT,
      observedAt: a.fetchedAt,
      rawLocator,
      extra: { _kogane: details },
    });
    const observations = [
      balance("total", "displayed_d_point_total", total, "json:$.total.amount", {
        amountBasis: "displayed-total",
        // This is a separate preview. Neither its sign nor a matching date
        // identifies a bucket, an award or a posted transaction.
        oneYearExpiry:
          oneYearExpiry === null
            ? null
            : {
                category: "unclassified",
                completeness: "unknown",
                rows: oneYearExpiry.map((row, index) => ({
                  ...row,
                  rawLocator: "json:$.oneYearExpiry[" + index + "]",
                })),
              },
      }),
      balance("limited", "displayed_d_point_limited", limited, "json:$.limited.amount", {
        amountBasis: "included-limited",
        includedIn: "json:$.total.amount",
      }),
      balance("regular", "derived_d_point_regular", regularRemainder, "json:$", {
        amountBasis: "total-minus-limited",
        inputs: ["json:$.total.amount", "json:$.limited.amount"],
      }),
    ];
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact: a,
          issues: [],
          observedCount: observations.length,
          evidenceRefs: ["json:$.total", "json:$.limited"],
        }),
      ],
    };
  },
};

export const dPointHistory: Parser = {
  name: "d-point-history",
  version: "1.0.0",
  accepts: (a) => accepts(a, "history"),
  parse(bytes, a) {
    const month = /^history:(\d{4}-\d{2})$/u.exec(a.fetchUnitKey ?? "")?.[1];
    if (!month) throw new Error("d_point_unit_ineligible");
    const rows = readDPointHistory(projection(bytes, a, month), month);
    // No stable provider identifier was visible. Keep every occurrence,
    // including identical rows, and never generate an event or match by value.
    const observations = rows.map((row, index): TransactionObservation => ({
      kind: "transaction",
      sourceAccount: MEMBER,
      status: row.status,
      currency: INSTRUMENT,
      amountText: row.signedPoints,
      amountScale: 0,
      observedAt: a.fetchedAt,
      asOf: row.reflectedDate,
      description: row.description,
      rawLocator: "json:$.rows[" + index + "]",
      extra: {
        _kogane: {
          amountBasis: "signed-points",
          dateBasis: "reflected-date",
          reflectedDate: row.reflectedDate,
          usedDate: row.usedDate,
          awardExpiresOn: row.expiresOn,
          category: row.category,
          providerStableId: "unavailable",
        },
      },
    }));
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
          evidenceRefs: [
            "json:$.monthValue",
            "json:$.monthLabel",
            "json:$.filter",
            observations.length ? "json:$.rows" : "json:$.emptyMessage",
          ],
          policyVersion: COVERAGE_POLICY_VERSION,
          failureCause: null,
          absenceMeaning: observations.length ? "not-applicable" : "unknown",
        },
      ],
    };
  },
};
