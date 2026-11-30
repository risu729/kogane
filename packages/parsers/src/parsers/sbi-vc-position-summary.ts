import type { ArtifactMeta, Parser, ParseResult } from "../types.ts";
import { acceptsSbiVcDataset, parseSbiVcEnvelope } from "./sbi-vc-common.ts";
import { containerClaim } from "./coverage.ts";

const DATASET = "position-summary";

export const sbiVcPositionSummary: Parser = {
  name: "sbi-vc-position-summary",
  // 0.2.1: an ISO provider timestamp whose date, clock or offset does not
  // exist is refused like the slash form (sbi-vc-common providerTimestamp);
  // every timestamp that exists reads exactly as in 0.2.0.
  // 0.3.0: a non-empty summary is refused (issue 1601). Only the empty body
  // has been observed; 0.2.x read every group as a positive `totalAmount`
  // holding, so a leveraged short read as a holding and a long and a short in
  // one `productId` refused the artifact as a duplicate.
  version: "0.3.0",

  accepts(artifact: ArtifactMeta): boolean {
    return acceptsSbiVcDataset(artifact, DATASET);
  },

  parse(bytes: Uint8Array, artifact: ArtifactMeta): ParseResult {
    const envelope = parseSbiVcEnvelope(bytes, DATASET);
    // The summary groups leveraged positions by asset and buy/sell direction
    // (docs/sources/sbi-vc-trade.md), but no captured summary has had a group,
    // so which field states the direction and what `totalAmount` and
    // `evaluationPl` mean for a short are unknown. Refuse until one is
    // observed rather than guess (ADR 0004).
    if (Object.keys(envelope.body).length > 0) {
      throw new Error(
        "json:$.body: a non-empty position summary is unobserved; its field meanings are unknown",
      );
    }
    // The validated body is empty: a complete-empty book.
    return {
      observations: [],
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: 0,
          evidenceRefs: ["json:$.body"],
        }),
      ],
    };
  },
};
