import { readPontaBalance } from "../../../domain/src/ponta.ts";
import type { ArtifactMeta, Parser } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8 } from "./util.ts";

function accepts(artifact: ArtifactMeta): boolean {
  return (
    artifact.sourceId === "ponta" &&
    artifact.dataset === "balance" &&
    artifact.mime === "application/json"
  );
}

export const pontaBalance: Parser = {
  name: "ponta-balance",
  version: "1.0.0",
  accepts,
  parse(bytes, artifact) {
    // Both Ponta blocks must come from one complete passbook inquiry.
    if (
      !accepts(artifact) ||
      bytes.length > 8 * 1024 ||
      artifact.url !== null ||
      artifact.fetchUnitKey !== "balance" ||
      artifact.artifactKey !== "balance.json" ||
      artifact.period != null ||
      (artifact.statementState != null && artifact.statementState !== "unknown") ||
      artifact.runStatus !== "success" ||
      artifact.runFailureCount !== 0
    )
      throw new Error("ponta_unit_ineligible");

    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("ponta_json_invalid");
    }
    const { amount, displayedExpiry, detailExpiry, validThrough } = readPontaBalance(value);
    return {
      observations: [
        {
          kind: "balance",
          sourceAccount: "ponta:member:points",
          metric: "displayed_ponta_points",
          amountScale: 0,
          amountText: amount,
          instrument: "PONTA_POINT",
          observedAt: artifact.fetchedAt,
          rawLocator: "json:$.summary.amount",
          extra: {
            _kogane: {
              displayedExpiry,
              detailExpiry,
              validThrough,
              corroboratedBy: "json:$.detail",
            },
          },
        },
      ],
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: 1,
          expectedCount: 1,
          evidenceRefs: ["json:$.summary", "json:$.detail"],
        }),
      ],
    };
  },
};
