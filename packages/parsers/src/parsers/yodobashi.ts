import { readYodobashiBalance } from "../../../domain/src/yodobashi.ts";
import type { ArtifactMeta, Parser } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8 } from "./util.ts";

function accepts(artifact: ArtifactMeta): boolean {
  return (
    artifact.sourceId === "yodobashi" &&
    artifact.dataset === "balance" &&
    artifact.mime === "application/json"
  );
}

export const yodobashiBalance: Parser = {
  name: "yodobashi-balance",
  version: "1.0.0",
  accepts,
  parse(bytes, artifact) {
    // No separate history or store-card view can complete this one inquiry.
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
      throw new Error("yodobashi_unit_ineligible");

    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("yodobashi_json_invalid");
    }
    const { amount, displayedExpiry, validThrough } = readYodobashiBalance(value);
    return {
      observations: [
        {
          kind: "balance",
          sourceAccount: "yodobashi:member:points",
          metric: "displayed_yodobashi_gold_points",
          amountScale: 0,
          amountText: amount,
          instrument: "YODOBASHI_GOLD_POINT",
          observedAt: artifact.fetchedAt,
          rawLocator: "json:$.amount",
          extra: { _kogane: { displayedExpiry, validThrough } },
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
          evidenceRefs: ["json:$.amount", "json:$.through"],
        }),
      ],
    };
  },
};
