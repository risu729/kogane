import { readWesterPointsBalance } from "../../../domain/src/wester.ts";
import type { ArtifactMeta, BalanceObservation, Parser } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8, unitScopeAdmitted } from "./util.ts";

function accepts(artifact: ArtifactMeta): boolean {
  return (
    artifact.sourceId === "wester" &&
    artifact.dataset === "points-balance" &&
    artifact.mime === "application/json"
  );
}

export const westerPointsBalance: Parser = {
  name: "wester-points-balance",
  version: "1.1.0",
  accepts,
  parse(bytes, artifact) {
    // A wallet or history inquiry does not complete the point balance snapshot.
    if (
      !accepts(artifact) ||
      bytes.length > 8 * 1024 ||
      artifact.url !== null ||
      artifact.fetchUnitKey !== "points-balance" ||
      artifact.artifactKey !== "points-balance.json" ||
      artifact.period != null ||
      (artifact.statementState != null && artifact.statementState !== "unknown") ||
      artifact.runStatus === "failed" ||
      ((artifact.runStatus !== "success" || artifact.runFailureCount !== 0) &&
        !unitScopeAdmitted(artifact))
    )
      throw new Error("wester_unit_ineligible");

    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("wester_json_invalid");
    }
    const { total, basic, limited, basicRows } = readWesterPointsBalance(value);
    const balance = (
      slot: "total" | "basic" | "limited",
      index: number,
      amountText: string,
      details: Record<string, unknown>,
    ): BalanceObservation => ({
      kind: "balance",
      sourceAccount: "wester:member:points:" + slot,
      metric: "displayed_wester_" + slot,
      amountScale: 0,
      amountText,
      instrument: "WESTER_POINT",
      observedAt: artifact.fetchedAt,
      rawLocator: "json:$.sections[" + index + "].rows[0][1]",
      extra: { _kogane: details },
    });
    const totalRef = "json:$.sections[0].rows[0][1]";
    const observations = [
      balance("total", 0, total, { amountBasis: "displayed-total" }),
      balance("basic", 1, basic, {
        amountBasis: "included-basic",
        includedIn: totalRef,
        // Keep quantities next to their observed days, never as an additional holding.
        validThroughRows: basicRows.map((row, index) => ({
          ...row,
          rawLocator: "json:$.sections[1].rows[" + (index + 1) + "]",
        })),
      }),
      balance("limited", 2, limited, { amountBasis: "included-limited", includedIn: totalRef }),
    ];
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: observations.length,
          expectedCount: 3,
          evidenceRefs: ["json:$.sections[0]", "json:$.sections[1]", "json:$.sections[2]"],
        }),
      ],
    };
  },
};
