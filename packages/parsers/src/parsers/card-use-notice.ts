// A card-use notice mail as Fumi offered it (ADR 0158): one mail, one row.
import {
  CARD_USE_NOTICE_INPUT_SCHEMA,
  cardUseNoticeTemplate,
  readCardUseNotice,
} from "../../../domain/src/card-use-notice.ts";
import { cardUseNoticeAsObservations } from "../card-use-notice.ts";
import type { ArtifactMeta, Parser } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8, isObject } from "./util.ts";

const SHA256 = /^[0-9a-f]{64}$/u;
const MAX_ADDRESS = 320;

function accepts(artifact: ArtifactMeta): boolean {
  return (
    artifact.sourceId === "card-use-notice" &&
    artifact.dataset === "card-use-notice" &&
    artifact.mime === "application/json"
  );
}

function fail(code: string): never {
  throw new Error(`card_use_notice_${code}`);
}

export const cardUseNotice: Parser = {
  name: "card-use-notice",
  version: "1.0.0",
  accepts,
  parse(bytes, artifact) {
    if (!accepts(artifact) || artifact.runStatus !== "success" || artifact.runFailureCount !== 0)
      fail("unit_ineligible");
    let value: unknown;
    try {
      value = JSON.parse(decodeUtf8(bytes));
    } catch {
      fail("json_invalid");
    }
    if (!isObject(value) || value["schemaVersion"] !== CARD_USE_NOTICE_INPUT_SCHEMA)
      fail("input_unsupported");
    const { source, input } = value as Record<string, unknown>;
    if (!isObject(source) || !isObject(input)) fail("input_unsupported");
    const mailRef = source["rawSha256"];
    const receivedAt = source["receivedAt"];
    const envelope = input["envelope"];
    const deliveredTo = isObject(envelope) ? envelope["to"] : undefined;
    const domain = input["authenticatedDomain"];
    const template = cardUseNoticeTemplate(input["from"], input["subject"]);
    if (template === null) fail("template_unsupported");
    if (typeof domain !== "string" || domain.toLowerCase() !== template.domain)
      fail("domain_unverified");
    if (
      typeof mailRef !== "string" ||
      !SHA256.test(mailRef) ||
      typeof receivedAt !== "string" ||
      typeof deliveredTo !== "string" ||
      deliveredTo.trim() === "" ||
      deliveredTo.length > MAX_ADDRESS ||
      typeof input["text"] !== "string"
    )
      fail("input_unsupported");
    return {
      observations: cardUseNoticeAsObservations({
        kind: "card_use_notice",
        mailRef,
        issuerSourceId: template.issuer,
        deliveredTo: deliveredTo.trim().toLowerCase(),
        ...readCardUseNotice(template.issuer, input["text"]),
        observedAt: receivedAt,
        rawLocator: "json:$.input.text",
      }),
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: 1,
          expectedCount: 1,
          evidenceRefs: ["json:$.input.text"],
        }),
      ],
    };
  },
};
