import { readMoppyBalance } from "../../../domain/src/moppy.ts";
import type { ArtifactMeta, Parser } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8 } from "./util.ts";

function accepts(artifact: ArtifactMeta): boolean {
  return (
    artifact.sourceId === "moppy" &&
    artifact.dataset === "balance" &&
    artifact.mime === "application/json"
  );
}

export const moppyBalance: Parser = {
  name: "moppy-balance",
  version: "1.0.0",
  accepts,
  parse(bytes, artifact) {
    // Only the summary contains the two quantities with the observed scopes.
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
      throw new Error("moppy_unit_ineligible");

    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("moppy_json_invalid");
    }
    const { held, pending } = readMoppyBalance(value);
    const common = {
      kind: "balance",
      amountScale: 0,
      instrument: "MOPPY_POINT",
      observedAt: artifact.fetchedAt,
    } as const;
    return {
      observations: [
        {
          ...common,
          sourceAccount: "moppy:member:held",
          metric: "displayed_moppy_held",
          amountText: held.amount,
          rawLocator: "json:$.summary[0]",
          extra: { _kogane: { amountBasis: "displayed-held", displayed: held.displayed } },
        },
        {
          ...common,
          sourceAccount: "moppy:member:pending",
          metric: "displayed_moppy_pending",
          amountText: pending.amount,
          rawLocator: "json:$.summary[1].amount",
          extra: { _kogane: { amountBasis: "pending-decision", displayed: pending.displayed } },
        },
      ],
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: 2,
          expectedCount: 2,
          evidenceRefs: ["json:$.summary[0]", "json:$.summary[1]"],
        }),
      ],
    };
  },
};
