import {
  readRecruitPointBalances,
  RECRUIT_LIMITED_SITES,
} from "../../../domain/src/recruit-point.ts";
import type { ArtifactMeta, BalanceObservation, Parser } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8 } from "./util.ts";

function accepts(artifact: ArtifactMeta): boolean {
  return (
    artifact.sourceId === "recruit-point" &&
    artifact.dataset === "balances" &&
    artifact.mime === "application/json"
  );
}

export const recruitPointBalances: Parser = {
  name: "recruit-point-balances",
  version: "1.0.0",
  accepts,
  parse(bytes, artifact) {
    // The one balance view is indivisible. A failed or partial run cannot
    // replace the previous view even if one fetch unit was successful.
    if (
      !accepts(artifact) ||
      bytes.length > 16 * 1024 ||
      artifact.url !== null ||
      artifact.fetchUnitKey !== "balances" ||
      artifact.artifactKey !== "balances.json" ||
      artifact.period != null ||
      (artifact.statementState != null && artifact.statementState !== "unknown") ||
      artifact.runStatus !== "success" ||
      artifact.runFailureCount !== 0
    )
      throw new Error("recruit_point_unit_ineligible");

    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      throw new Error("recruit_point_json_invalid");
    }
    const { common, sites } = readRecruitPointBalances(value);
    const fields = {
      kind: "balance",
      amountScale: 0,
      instrument: "RECRUIT_POINT",
      observedAt: artifact.fetchedAt,
    } as const;
    const observations: BalanceObservation[] = [
      {
        ...fields,
        sourceAccount: "recruit-point:member:common",
        metric: "displayed_recruit_points",
        amountText: common.points,
        rawLocator: "json:$.common",
        extra: { _kogane: { displayedExpiry: common.displayedExpiry } },
      },
      ...sites.map((row, index) => ({
        ...fields,
        sourceAccount: "recruit-point:member:limited:" + row.site,
        metric: "displayed_site_limited_points",
        amountText: row.points,
        rawLocator: "json:$.sites[" + index + "]",
        extra: {
          _kogane: {
            site: row.site,
            earliestExpiry: row.earliestExpiry,
            // The earliest date is not evidence for a particular lot size.
            expiringPoints: null,
          },
        },
      })),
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
          expectedCount: 1 + RECRUIT_LIMITED_SITES.length,
          evidenceRefs: ["json:$.common", "json:$.sites", "json:$.limited", "json:$.total"],
        }),
      ],
    };
  },
};
