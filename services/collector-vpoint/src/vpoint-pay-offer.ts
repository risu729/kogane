// V Point Pay notices that Fumi offers this owner (ADR 0115, amendment
// 2026-12-23). Fumi keeps the original message and offers only the decoded
// fields the manifest names, so what is stored here is that exact input and the
// event read from it, never a rebuilt message.
import { sha256Hex } from "../../../packages/collection/src/digest";
import { isCollectorRecipient } from "./email";
import { canonicalJson, type FumiOfferRequest } from "./fumi-offer";
import {
  canonicalMailbox,
  EVENT_SCHEMA_V2,
  NUMERIC_REVISION,
  offeredNoticeType,
  readNotice,
  VPOINT_PAY_SENDER,
  type OfferedNoticeType,
  type VPointPayNoticeFields,
} from "./vpoint-pay-email";

const VPOINT_PAY_DOMAIN = "prepaid.smbc-card.com";
const OFFER_INPUT_SCHEMA = "vpoint-pay-fumi-offer-input-v1";
const PROVENANCE_SCHEMA_V3 = "vpoint-pay-email-source-provenance-v3";
/**
 * The bounds `v-point-pay-notification-event` puts on an event. A notice outside
 * them is declined: once it is `handled`, Fumi tells nobody, and an event the
 * parser refuses would be lost without a sign.
 */
const MAX_FIGURE = 1_000_000_000_000;
const MAX_SUBJECT = 500;
const MAX_FIELD = 2_000;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;

interface VPointPayOfferEvent extends VPointPayNoticeFields {
  schemaVersion: typeof EVENT_SCHEMA_V2;
  /** SHA-256 of the original message, as Fumi received and archived it. */
  id: string;
  /** Fumi does not offer the Message-ID. */
  sourceMessageId: null;
  occurredAt: string;
  eventType: OfferedNoticeType;
  subject: string;
  sourceProvenance: {
    schemaVersion: typeof PROVENANCE_SCHEMA_V3;
    delivery: "fumi-offer";
    storedMessageScope: "fumi-offer-input";
    /** Fumi reads this from the authentication verdict Cloudflare wrote at receipt. */
    sourceVerification: "sender_domain_authenticated";
    authenticationProvenance: "fumi-authenticated-domain";
    authenticatedDomain: typeof VPOINT_PAY_DOMAIN;
    envelopeFrom: string;
    envelopeTo: string;
    messageFrom: typeof VPOINT_PAY_SENDER;
    outerMessageSha256: string;
    fumiEventId: string;
    /** Fumi does not offer the Date header, so the event is dated by receipt. */
    occurredAtBasis: "fumi-received-at";
  };
}

export interface PreparedVPointPayOffer {
  readonly event: VPointPayOfferEvent;
  readonly transformerVersion: typeof NUMERIC_REVISION;
  readonly offerInput: Uint8Array;
  readonly offerInputSha256: string;
  readonly normalized: Uint8Array;
  readonly normalizedSha256: string;
}

/** Why a notice is left to Fumi's own rules; a closed code that is safe to log. */
export type VPointPayDecline =
  | "domain_unverified"
  | "envelope_invalid"
  | "recipient_mismatch"
  | "body_unsupported";

/** The notice type when the offer is an official V Point Pay notice, else null. */
export function offeredVPointPayNotice(input: FumiOfferRequest["input"]): OfferedNoticeType | null {
  if (canonicalMailbox(input.from ?? "") !== VPOINT_PAY_SENDER) return null;
  return offeredNoticeType(input.subject ?? "");
}

export async function prepareVPointPayOffer(
  offer: FumiOfferRequest,
  eventType: OfferedNoticeType,
  expectedRecipient: string,
): Promise<PreparedVPointPayOffer | { readonly declined: VPointPayDecline }> {
  const { source, input } = offer;
  if (input.authenticatedDomain?.toLowerCase() !== VPOINT_PAY_DOMAIN)
    return { declined: "domain_unverified" };
  const envelopeFrom = canonicalMailbox(input.envelope?.from ?? "");
  const envelopeTo = canonicalMailbox(input.envelope?.to ?? "");
  if (!envelopeFrom || !envelopeTo || CONTROL.test(envelopeFrom) || CONTROL.test(envelopeTo))
    return { declined: "envelope_invalid" };
  // Never the To header: a copy that Gmail relays keeps that header but arrives
  // at another address, and must not become a second event.
  if (!isCollectorRecipient(envelopeTo, [expectedRecipient]))
    return { declined: "recipient_mismatch" };
  const subject = (input.subject ?? "").trim();
  const { fields } = readNotice(eventType, input.text ?? "");
  if (!bounded(subject, MAX_SUBJECT) || !readable(fields)) return { declined: "body_unsupported" };
  const event: VPointPayOfferEvent = {
    schemaVersion: EVENT_SCHEMA_V2,
    id: source.rawSha256,
    sourceMessageId: null,
    occurredAt: source.receivedAt,
    eventType,
    subject,
    ...fields,
    sourceProvenance: {
      schemaVersion: PROVENANCE_SCHEMA_V3,
      delivery: "fumi-offer",
      storedMessageScope: "fumi-offer-input",
      sourceVerification: "sender_domain_authenticated",
      authenticationProvenance: "fumi-authenticated-domain",
      authenticatedDomain: VPOINT_PAY_DOMAIN,
      envelopeFrom,
      envelopeTo,
      messageFrom: VPOINT_PAY_SENDER,
      outerMessageSha256: source.rawSha256,
      fumiEventId: source.eventId,
      occurredAtBasis: "fumi-received-at",
    },
  };
  const encoder = new TextEncoder();
  const offerInput = encoder.encode(
    canonicalJson({
      schemaVersion: OFFER_INPUT_SCHEMA,
      manifestVersion: offer.manifestVersion,
      source,
      input,
    }),
  );
  const normalized = encoder.encode(JSON.stringify(event));
  return {
    event,
    transformerVersion: NUMERIC_REVISION,
    offerInput,
    offerInputSha256: await sha256Hex(offerInput),
    normalized,
    normalizedSha256: await sha256Hex(normalized),
  };
}

/** The amount must be stated, and every value must be one the parser accepts. */
function readable(fields: VPointPayNoticeFields): boolean {
  return (
    fields.amountYen !== null &&
    [fields.amountYen, fields.usedPoints, fields.balanceYen].every(
      (figure) => figure === null || (figure >= 0 && figure <= MAX_FIGURE),
    ) &&
    [fields.merchant, fields.detail].every((value) => value === null || bounded(value, MAX_FIELD))
  );
}

function bounded(value: string, maximum: number): boolean {
  return value.length > 0 && value.length <= maximum && !CONTROL.test(value);
}
