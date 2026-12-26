import {
  readWesterHistoryMonth,
  WESTER_HISTORY_MAX_BYTES,
} from "../../../domain/src/wester-history.ts";
import type { ArtifactMeta, Parser, TransactionObservation } from "../types.ts";
import { containerScopeKey, COVERAGE_POLICY_VERSION } from "./coverage.ts";
import { decodeUtf8, unitScopeAdmitted } from "./util.ts";

const accepts = (a: ArtifactMeta) =>
  a.sourceId === "wester" && a.dataset === "points-history" && a.mime === "application/json";

export const westerPointsHistory: Parser = {
  name: "wester-points-history",
  version: "1.0.0",
  accepts,
  parse(bytes, a) {
    const month = /^points-history:(\d{4}-\d{2})$/u.exec(a.fetchUnitKey ?? "")?.[1];
    if (
      !accepts(a) ||
      !month ||
      a.url !== null ||
      bytes.length > WESTER_HISTORY_MAX_BYTES ||
      a.artifactKey !== "points-history/" + month + ".json" ||
      (a.period != null && a.period !== month) ||
      (a.statementState != null && a.statementState !== "unknown") ||
      a.runStatus === "failed" ||
      ((a.runStatus !== "success" || a.runFailureCount !== 0) && !unitScopeAdmitted(a))
    )
      throw new Error("wester_history_unit_ineligible");
    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("wester_history_json_invalid");
    }
    const read = readWesterHistoryMonth(value);
    if (read.month !== month) throw new Error("wester_history_unit_ineligible");
    // The page shows no row id, so equal rows stay two occurrences.
    const observations = read.rows.map((row, index): TransactionObservation => ({
      kind: "transaction",
      sourceAccount: "wester:member:points",
      // The page has no column for the kind of a row. A minus can be a use, an
      // expiry or a correction, and only the text says which.
      status: row.points.startsWith("-") ? "reported-decrease" : "reported-increase",
      currency: "WESTER_POINT",
      amountText: row.points,
      amountScale: 0,
      observedAt: a.fetchedAt,
      asOf: row.date,
      description: row.note ? row.content + " " + row.note : row.content,
      rawLocator: "json:$.rows[" + index + "]",
      extra: {
        _kogane: {
          amountBasis: "signed-points",
          dateBasis: "displayed-date",
          place: row.place,
          content: row.content,
          note: row.note || null,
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
          evidenceRefs: ["json:$.month", "json:$.rows"],
          policyVersion: COVERAGE_POLICY_VERSION,
          failureCause: null,
          absenceMeaning: observations.length ? "not-applicable" : "unknown",
        },
      ],
    };
  },
};
