// Fumi hands Kogane a copy of each card-use notice (ADR 0159). The offered input
// is stored as evidence, one run per mail, and the `card-use-notice` parser reads
// it. Nothing is claimed: Fumi's rules decide what happens to the mail, and no
// login or collection starts from it.
//
// The run is named by Fumi's operation and its attempt by the body's digest, so
// the stored terminal is itself the receipt and no table keeps one.
import { persistRun } from "../../../packages/collection/src/writer.ts";
import { sha256Hex as bytesSha256Hex } from "../../../packages/collection/src/digest.ts";
import { readTerminal } from "../../../packages/collection/src/reader.ts";
import type { R2BucketLike } from "../../../packages/collection/src/bucket.ts";
import type { PersistRunPlan } from "../../../packages/collection/src/writer.ts";
import {
  CARD_USE_NOTICE_INPUT_SCHEMA,
  CARD_USE_NOTICE_TEMPLATES,
  cardUseNoticeTemplate,
  type CardUseNoticeIssuer,
} from "../../../packages/domain/src/card-use-notice.ts";
import {
  canonicalJson,
  parseFumiOffer,
  parseReceiptRequest,
  receiptOf,
  sameRequest,
  sha256Hex,
  type FumiOffer,
  type OwnerReceipt,
  type OwnerResult,
} from "./fumi-offer";

const CARD_USE_NOTICE_SOURCE = "card-use-notice";
const CARD_USE_NOTICE_PRODUCER = "collector-card-use-notice";
export const CARD_USE_NOTICE_PLUGIN_ID = "kogane-card-use-notice";
export const CARD_USE_NOTICE_MANIFEST_VERSION = "1.0.0";
const ARTIFACT_KEY = "fumi-offer-input.json";

export const CARD_USE_NOTICE_MANIFEST_JSON = JSON.stringify({
  schemaVersion: 1,
  pluginId: CARD_USE_NOTICE_PLUGIN_ID,
  version: CARD_USE_NOTICE_MANIFEST_VERSION,
  protocol: "fumi-offer-v1",
  mode: "observer",
  inputFields: ["subject", "from"],
  offerInputFields: ["from", "subject", "text", "envelope", "authenticatedDomain"],
  capabilities: ["offer"],
  match: CARD_USE_NOTICE_TEMPLATES.map(
    ({ from, subject }) =>
      `(from == ${JSON.stringify(from)} && subject == ${JSON.stringify(subject)})`,
  ).join(" || "),
});

const ATTEMPT_PREFIX = "request-";

async function cardUseNoticeRunPlan(
  offer: FumiOffer,
  /** The unit, so that an unread mail of one issuer is not covered by the other's. */
  unitKey: CardUseNoticeIssuer,
): Promise<PersistRunPlan> {
  const bytes = new TextEncoder().encode(
    canonicalJson({
      schemaVersion: CARD_USE_NOTICE_INPUT_SCHEMA,
      manifestVersion: offer.manifestVersion,
      source: offer.source,
      input: offer.input,
    }),
  );
  return {
    run: {
      source: CARD_USE_NOTICE_SOURCE,
      producer: CARD_USE_NOTICE_PRODUCER,
      producerVersion: CARD_USE_NOTICE_MANIFEST_VERSION,
      runId: offer.operationId,
      attemptId: `${ATTEMPT_PREFIX}${offer.bodySha256}`,
      acquisitionSessionRef: `email-${offer.source.rawSha256}`,
      requestedScope: {
        scopeKind: "unspecified",
        startValue: null,
        endValue: null,
        unitKeys: [unitKey],
      },
      startedAt: offer.source.receivedAt,
      completedAt: offer.source.receivedAt,
      providerOutcome: "success",
      coverageStatus: "complete",
      persistenceComplete: true,
      units: [{ unitKey, unitKind: "message", artifactCount: 1, coverageStatus: "complete" }],
      ranges: [],
      reports: [],
      // Fumi keeps the original mail, so the step names no input (ADR 0021).
      transformations: [
        {
          transformationId: `${ARTIFACT_KEY}:reencoded`,
          stepKind: "reencoded",
          transformerId: CARD_USE_NOTICE_PRODUCER,
          transformerVersion: CARD_USE_NOTICE_MANIFEST_VERSION,
          inputArtifactKeys: [],
          outputArtifactKey: ARTIFACT_KEY,
        },
      ],
    },
    artifacts: [
      {
        artifactKey: ARTIFACT_KEY,
        sha256: await bytesSha256Hex(bytes),
        byteSize: bytes.byteLength,
        mediaType: "application/json",
        role: "collector_derived",
        unitKey,
        body: { kind: "bytes", bytes },
      },
    ],
  };
}

function log(source: string | null, result: OwnerResult, reason: string | null): void {
  console.log(JSON.stringify({ event: "card-use-notice-offer", source, result, reason }));
}

/** Only a stored notice has a receipt: what was not stored can be offered again. */
export async function cardUseNoticeReceipt(
  bucket: R2BucketLike,
  value: unknown,
): Promise<OwnerReceipt> {
  const request = parseReceiptRequest(value);
  const stored = await readTerminal(bucket, CARD_USE_NOTICE_SOURCE, request.operationId);
  if (stored.outcome === "missing") return receiptOf(request, "not_found");
  if (stored.outcome !== "found") throw new Error("card_use_notice_terminal_unreadable");
  return receiptOf(
    request,
    sameRequest(request, stored.manifest.attemptId.slice(ATTEMPT_PREFIX.length))
      ? "handled"
      : "rejected",
  );
}

/**
 * Stores one offered notice. Every write is idempotent, so any storage failure
 * is `retryable_error`: the same operation can be offered again. The text is not
 * read here. A notice in a form the parser does not know is stored and shows as
 * a parse error, instead of being lost.
 */
export async function cardUseNoticeOffer(
  bucket: R2BucketLike,
  value: unknown,
): Promise<OwnerReceipt> {
  const offer = await parseFumiOffer(value);
  const template = cardUseNoticeTemplate(offer.input["from"], offer.input["subject"]);
  const source = template?.issuer ?? null;
  const answer = (result: OwnerResult, reason: string | null): OwnerReceipt => {
    log(source, result, reason);
    return receiptOf(offer, result);
  };
  if (
    offer.pluginId !== CARD_USE_NOTICE_PLUGIN_ID ||
    (offer.manifestSha256 !== undefined &&
      offer.manifestSha256 !== (await sha256Hex(CARD_USE_NOTICE_MANIFEST_JSON)))
  )
    return answer("rejected", "manifest_mismatch");
  if (template === null) return answer("not_applicable", "unknown_notice");
  if (offer.input.authenticatedDomain?.toLowerCase() !== template.domain)
    return answer("not_applicable", "domain_unverified");
  try {
    const persisted = await persistRun(bucket, await cardUseNoticeRunPlan(offer, template.issuer));
    // The operation is stored with other bytes. Without a request digest its id
    // alone says that it is the same offer, as in `cardUseNoticeReceipt`.
    if (persisted.outcome === "conflict" && persisted.storedDigest !== null)
      return answer(
        offer.requestSha256 === undefined ? "handled" : "rejected",
        "operation_conflict",
      );
    // Also a stored terminal that could not be read back just now.
    if (persisted.outcome === "conflict" || persisted.outcome === "incomplete")
      return answer("retryable_error", "store_unavailable");
  } catch {
    return answer("retryable_error", "store_unavailable");
  }
  return answer("handled", null);
}
