import { JMB_MILEAGE_MAX_BYTES, readJmbMileageBalance } from "../../../domain/src/jmb.ts";
import type { ArtifactMeta, Parser } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8, unitScopeAdmitted } from "./util.ts";

function accepts(a: ArtifactMeta) {
  return a.sourceId === "jal" && a.dataset === "miles-balance" && a.mime === "application/json";
}

export const jmbMileageBalance: Parser = {
  name: "jal-mileage-bank-miles-balance",
  version: "2.1.0",
  accepts,
  parse(bytes, a) {
    if (
      !accepts(a) ||
      bytes.length > JMB_MILEAGE_MAX_BYTES ||
      a.url !== null ||
      a.fetchUnitKey !== "miles-balance" ||
      a.artifactKey !== "miles-balance.json" ||
      a.runWindow != null ||
      a.period != null ||
      (a.statementState != null && a.statementState !== "unknown") ||
      a.runStatus === "failed" ||
      ((a.runStatus !== "success" || a.runFailureCount !== 0) && !unitScopeAdmitted(a))
    )
      throw new Error("jmb_mileage_unit_ineligible");

    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("jmb_mileage_json_invalid");
    }
    const { amount, displayed, asOf, expiryDisplay } = readJmbMileageBalance(value);
    return {
      observations: [
        {
          kind: "balance",
          sourceAccount: "jal-mileage-bank:member:miles",
          metric: "displayed_jmb_valid_miles",
          instrument: "JMB_MILE",
          amountScale: 0,
          amountText: amount,
          asOf,
          observedAt: a.fetchedAt,
          rawLocator: "json:$.balance[2]",
          extra: { _kogane: { amountBasis: "displayed-valid-miles", displayed, expiryDisplay } },
        },
      ],
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact: a,
          issues: [],
          observedCount: 1,
          expectedCount: 1,
          evidenceRefs: ["json:$.balance"],
        }),
      ],
    };
  },
};
