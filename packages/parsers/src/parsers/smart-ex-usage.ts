import { readSmartExUsageHistory } from "../../../domain/src/smart-ex-usage.ts";
import type { ArtifactMeta, Parser, TransactionObservation } from "../types.ts";
import { containerScopeKey, COVERAGE_POLICY_VERSION } from "./coverage.ts";
import { stableFingerprint } from "./sbi-strict.ts";
import { decimalToMinorUnits, decodeUtf8, unitScopeAdmitted } from "./util.ts";

const accepts = (a: ArtifactMeta) =>
  a.sourceId === "smart-ex" && a.dataset === "usage-history" && a.mime === "application/json";

export const smartExUsageHistory: Parser = {
  name: "smart-ex-usage-history",
  version: "1.0.0",
  accepts,
  parse(bytes, a) {
    if (
      !accepts(a) ||
      a.url !== null ||
      bytes.length > 256 * 1024 ||
      a.fetchUnitKey !== "usage-history" ||
      a.artifactKey !== "usage-history.json" ||
      a.period != null ||
      (a.statementState != null && a.statementState !== "unknown") ||
      a.runStatus === "failed" ||
      ((a.runStatus !== "success" || a.runFailureCount !== 0) && !unitScopeAdmitted(a))
    )
      throw new Error("smart_ex_unit_ineligible");
    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("smart_ex_json_invalid");
    }
    const { from, to, reservations } = readSmartExUsageHistory(value);
    // The range ends the day before the capture. The displayed day is a day in
    // Japan (UTC+9).
    const captureDay = new Date(Date.parse(a.fetchedAt) + 9 * 3_600_000).toISOString().slice(0, 10);
    if (to >= captureDay) throw new Error("smart_ex_shape_unsupported");
    const occurrences = new Map<string, number>();
    const observations = reservations.flatMap(({ number, rows }, reservation) =>
      rows.map((row, index): TransactionObservation => {
        const { billedOn, kind, status, rideDate, amountYen } = row;
        // The ride day is no part of the identity: a cancellation removes it
        // from the purchase. Days are complete, so equal rows of a day keep
        // their count in every later window that still holds the day.
        const fingerprint = stableFingerprint({ number, billedOn, kind, amountYen });
        const occurrence = occurrences.get(fingerprint) ?? 0;
        occurrences.set(fingerprint, occurrence + 1);
        const amountMinor = decimalToMinorUnits(amountYen, "JPY");
        return {
          kind: "transaction",
          sourceAccount: "smart-ex:member:usage",
          externalId: ["smart-ex", "usage-history", fingerprint, occurrence].join(":"),
          status,
          amountText: amountYen,
          amountScale: 0,
          currency: "JPY",
          ...(amountMinor === undefined ? {} : { amountMinor }),
          asOf: billedOn,
          observedAt: a.fetchedAt,
          description: kind,
          rawLocator: "json:$.reservations[" + reservation + "].rows[" + index + "]",
          extra: {
            _kogane: {
              identityOrigin: "provider-fields-and-occurrence",
              duplicateOccurrenceScope: "capture",
              amountBasis: "charged-to-card",
              dateBasis: "billing-day",
              reservationNumber: number,
              rideDate,
              window: { from, to },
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
          evidenceRefs: [
            "json:$.range",
            observations.length ? "json:$.reservations" : "json:$.emptyMessage",
          ],
          policyVersion: COVERAGE_POLICY_VERSION,
          failureCause: null,
          absenceMeaning: observations.length ? "not-applicable" : "unknown",
        },
      ],
    };
  },
};
