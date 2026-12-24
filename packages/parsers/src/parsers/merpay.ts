import { readMerpayPointsBalance } from "../../../domain/src/merpay.ts";
import type { ArtifactMeta, BalanceObservation, Parser } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8 } from "./util.ts";

function accepts(artifact: ArtifactMeta) {
  return (
    artifact.sourceId === "mercari-family" &&
    artifact.dataset === "points-balance" &&
    artifact.mime === "application/json"
  );
}

export const merpayPointsBalance: Parser = {
  name: "merpay-points-balance",
  version: "1.0.0",
  accepts,
  parse(bytes, artifact) {
    if (
      !accepts(artifact) ||
      bytes.length > 8 * 1024 ||
      artifact.url !== null ||
      artifact.fetchUnitKey !== "points-balance" ||
      artifact.artifactKey !== "points-balance.json" ||
      artifact.period != null ||
      artifact.runWindow != null ||
      (artifact.statementState != null && artifact.statementState !== "unknown") ||
      artifact.runStatus !== "success" ||
      artifact.runFailureCount !== 0
    )
      throw new Error("merpay_points_unit_ineligible");
    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("merpay_points_json_invalid");
    }
    const { amount, validThroughRows } = readMerpayPointsBalance(value);
    const observation: BalanceObservation = {
      kind: "balance",
      sourceAccount: "merpay:member:points",
      metric: "displayed_merpay_points",
      instrument: "MERPAY_POINT",
      amountText: amount,
      amountScale: 0,
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.summary.amount",
      extra: {
        _kogane: {
          amountBasis: "displayed-merpay-points",
          validThroughRows: validThroughRows.map((row, index) => ({
            ...row,
            rawLocator: "json:$.expiry.rows[" + index + "]",
          })),
        },
      },
    };
    return {
      observations: [observation],
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: 1,
          expectedCount: 1,
          evidenceRefs: ["json:$.summary", "json:$.expiry"],
        }),
      ],
    };
  },
};
