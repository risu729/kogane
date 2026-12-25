import { JMB_ACTIVITY_MAX_BYTES, readJmbActivityMonth } from "../../../domain/src/jmb-activity.ts";
import type { ArtifactMeta, Parser, TransactionObservation } from "../types.ts";
import { containerScopeKey, COVERAGE_POLICY_VERSION } from "./coverage.ts";
import { decodeUtf8, unitScopeAdmitted } from "./util.ts";

const accepts = (a: ArtifactMeta) =>
  a.sourceId === "jal" && a.dataset === "miles-activity" && a.mime === "application/json";

export const jmbMileageActivity: Parser = {
  name: "jal-mileage-bank-miles-activity",
  version: "1.0.0",
  accepts,
  parse(bytes, a) {
    const month = /^miles-activity:(\d{4}-\d{2})$/u.exec(a.fetchUnitKey ?? "")?.[1];
    if (
      !accepts(a) ||
      !month ||
      a.url !== null ||
      bytes.length > JMB_ACTIVITY_MAX_BYTES ||
      a.artifactKey !== "miles-activity/" + month + ".json" ||
      (a.period != null && a.period !== month) ||
      (a.statementState != null && a.statementState !== "unknown") ||
      a.runStatus === "failed" ||
      ((a.runStatus !== "success" || a.runFailureCount !== 0) && !unitScopeAdmitted(a))
    )
      throw new Error("jmb_activity_unit_ineligible");
    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("jmb_activity_json_invalid");
    }
    const read = readJmbActivityMonth(value);
    if (read.month !== month) throw new Error("jmb_activity_unit_ineligible");
    // The page shows no row id, so equal rows stay two occurrences.
    const observations = read.rows.map((row, index): TransactionObservation => ({
      kind: "transaction",
      sourceAccount: "jal-mileage-bank:member:miles",
      // The page has no column for the kind of a row. A minus can be a use, an
      // expiry or a correction, and only the text says which.
      status:
        row.total === "0"
          ? "reported-unchanged"
          : row.total.startsWith("-")
            ? "reported-decrease"
            : "reported-increase",
      currency: "JMB_MILE",
      amountText: row.total,
      amountScale: 0,
      observedAt: a.fetchedAt,
      asOf: row.date,
      description: row.description,
      rawLocator: "json:$.rows[" + index + "]",
      extra: {
        _kogane: {
          amountBasis: "signed-miles",
          dateBasis: "displayed-date",
          miles: row.miles,
          bonusMiles: row.bonus,
          validMilesAfter: row.balance,
          flight: row.flight,
          flyOnPoints: row.flyOnPoints,
          flightCount: row.flights,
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
          evidenceRefs: ["json:$.month", observations.length ? "json:$.rows" : "json:$.opening"],
          policyVersion: COVERAGE_POLICY_VERSION,
          failureCause: null,
          absenceMeaning: observations.length ? "not-applicable" : "unknown",
        },
      ],
    };
  },
};
