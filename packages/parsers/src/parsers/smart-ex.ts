import {
  readSmartExPointsBalance,
  readSmartExPointsHistory,
} from "../../../domain/src/smart-ex.ts";
import type { ArtifactMeta, BalanceObservation, Parser, TransactionObservation } from "../types.ts";
import { containerClaim, containerScopeKey, COVERAGE_POLICY_VERSION } from "./coverage.ts";
import { decodeUtf8, unitScopeAdmitted } from "./util.ts";

const MEMBER = "smart-ex:member:points";
const INSTRUMENT = "EX_POINT";
const accepts = (a: ArtifactMeta, dataset: string) =>
  a.sourceId === "smart-ex" && a.dataset === dataset && a.mime === "application/json";

function projection(bytes: Uint8Array, a: ArtifactMeta, month: string | null): unknown {
  const dataset = month === null ? "points-balance" : "points-history";
  if (
    !accepts(a, dataset) ||
    a.url !== null ||
    bytes.length > 256 * 1024 ||
    a.fetchUnitKey !== (month === null ? dataset : dataset + ":" + month) ||
    a.artifactKey !== (month === null ? dataset : dataset + "/" + month) + ".json" ||
    (a.period != null && a.period !== month) ||
    (a.statementState != null && a.statementState !== "unknown") ||
    a.runStatus === "failed" ||
    ((a.runStatus !== "success" || a.runFailureCount !== 0) && !unitScopeAdmitted(a))
  )
    throw new Error("smart_ex_unit_ineligible");
  try {
    return JSON.parse(decodeUtf8(bytes));
  } catch {
    throw new Error("smart_ex_json_invalid");
  }
}

export const smartExPointsBalance: Parser = {
  name: "smart-ex-points-balance",
  version: "1.0.0",
  accepts: (a) => accepts(a, "points-balance"),
  parse(bytes, a) {
    const { total, basic, limited } = readSmartExPointsBalance(projection(bytes, a, null));
    const balance = (
      slot: "total" | "basic" | "limited",
      amountText: string,
      path: string,
      details: Record<string, unknown>,
    ): BalanceObservation => ({
      kind: "balance",
      sourceAccount: MEMBER + ":" + slot,
      metric: "displayed_ex_point_" + slot,
      amountText,
      amountScale: 0,
      instrument: INSTRUMENT,
      observedAt: a.fetchedAt,
      rawLocator: path + ".amount",
      extra: { _kogane: details },
    });
    const included = (slot: "basic" | "limited", { amount, rows }: typeof basic, index: number) => {
      const path = "json:$.categories[" + index + "]";
      return balance(slot, amount, path, {
        amountBasis: "included-" + slot,
        includedIn: "json:$.amount",
        // The parts of this amount by last valid day, never further holdings.
        validThroughRows: rows.map((row, position) => ({
          ...row,
          rawLocator: path + ".rows[" + position + "]",
        })),
      });
    };
    const observations = [
      balance("total", total, "json:$", { amountBasis: "displayed-total" }),
      included("basic", basic, 0),
      included("limited", limited, 1),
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
          expectedCount: 3,
          evidenceRefs: ["json:$.amount", "json:$.categories[0]", "json:$.categories[1]"],
        }),
      ],
    };
  },
};

export const smartExPointsHistory: Parser = {
  name: "smart-ex-points-history",
  version: "1.0.0",
  accepts: (a) => accepts(a, "points-history"),
  parse(bytes, a) {
    const month = /^points-history:(\d{4}-\d{2})$/u.exec(a.fetchUnitKey ?? "")?.[1];
    if (!month) throw new Error("smart_ex_unit_ineligible");
    const rows = readSmartExPointsHistory(projection(bytes, a, month), month);
    // The page shows no row id, so equal rows stay two occurrences.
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
          rideDate: row.rideDate,
          reservationNumber: row.reservationNumber,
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
            "json:$.month",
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
