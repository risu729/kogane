import PostalMime, { type Email } from "postal-mime";
import { sha256Hex } from "../../../packages/collection/src/digest";

export const VPOINT_PAY_SENDER = "info@prepaid.smbc-card.com";
const MAX_RFC822_DEPTH = 2;
export const EVENT_SCHEMA_V2 = "vpoint-pay-email-event-v2";
export const NUMERIC_REVISION = "vpoint-pay-email-event-v2.1";

export type VPointPayEmailEventType = "usage" | "charge" | "balance-addition" | "declined";

interface VPointPayEmailEvent {
  schemaVersion: "vpoint-pay-email-event-v1" | typeof EVENT_SCHEMA_V2;
  id: string;
  sourceMessageId: string | null;
  occurredAt: string;
  eventType: VPointPayEmailEventType;
  subject: string;
  merchant: string | null;
  detail: string | null;
  amountYen: number | null;
  usedPoints: number | null;
  balanceYen: number | null;
  sourceProvenance?: VPointPayEmailSourceProvenance;
}

interface VPointPayEmailSourceProvenance {
  schemaVersion: "vpoint-pay-email-source-provenance-v2";
  delivery: "direct" | "forwarded-rfc822";
  storedMessageScope: "smtp-message" | "forwarded-rfc822-part";
  sourceVerification: "source_unverified";
  envelopeFrom: string;
  envelopeTo: string;
  /**
   * RFC 5322 From of the stored message: the official notification itself
   * for direct delivery, the inner forwarded part otherwise. Recorded so the
   * parser can check the sender of both forms (ADR 0115).
   */
  messageFrom: string;
  outerMessageSha256: string;
  authenticationProvenance: "not-exposed-by-cloudflare-email-event";
}

export interface ParsedVPointPayEmail {
  readonly transformerVersion?: typeof NUMERIC_REVISION;
  event: VPointPayEmailEvent;
  raw: Uint8Array;
  delivery: "direct" | "forwarded-rfc822";
  /** RFC 5322 From of `raw`, canonicalized; `normalize` accepts only the official sender. */
  messageFrom: string;
  outerMessageSha256: string;
}

export interface StoredVPointPayEmail {
  event: VPointPayEmailEvent;
  rawKey: string;
  normalizedKey: string;
  duplicate: boolean;
}

/**
 * The pair this collector keeps for one notification: the message as it
 * arrived and the normalized event derived from it, with the digests and the
 * legacy object keys. Both storage targets persist exactly these bytes —
 * `storeVPointPayEmail` into the per-source bucket, the shared target into the
 * common DATA bucket — so switching the target cannot change what is kept.
 */
export interface PreparedVPointPayEmail {
  readonly transformerVersion?: typeof NUMERIC_REVISION;
  event: VPointPayEmailEvent;
  raw: Uint8Array;
  rawSha256: string;
  rawKey: string;
  normalized: Uint8Array;
  normalizedSha256: string;
  normalizedKey: string;
  delivery: "direct" | "forwarded-rfc822";
  outerMessageSha256: string;
}

export async function parseVPointPayEmail(
  raw: ArrayBuffer | Uint8Array,
): Promise<ParsedVPointPayEmail | null> {
  const bytes = toBytes(raw);
  return parseCandidate(bytes, 0, await sha256Hex(bytes));
}

export function shouldForwardToMailbox(parsed: ParsedVPointPayEmail | null): boolean {
  return parsed === null || parsed.delivery === "direct";
}

export async function prepareVPointPayEmail(options: {
  parsed: ParsedVPointPayEmail;
  envelopeFrom: string;
  envelopeTo: string;
  expectedRecipient: string;
}): Promise<PreparedVPointPayEmail> {
  const { raw } = options.parsed;
  const envelopeFrom = canonicalMailbox(options.envelopeFrom);
  const envelopeTo = canonicalMailbox(options.envelopeTo);
  const expectedRecipient = canonicalMailbox(options.expectedRecipient);
  // The only recipient check: the parser records the recipient but takes no
  // configuration to compare it with (ADR 0115).
  if (!envelopeFrom || !envelopeTo || !expectedRecipient || envelopeTo !== expectedRecipient) {
    throw new Error("vpoint_pay_email_envelope_invalid");
  }
  if (options.parsed.delivery === "direct" && envelopeFrom !== VPOINT_PAY_SENDER) {
    throw new Error("vpoint_pay_email_envelope_sender_invalid");
  }
  if (canonicalMailbox(options.parsed.messageFrom) !== VPOINT_PAY_SENDER) {
    throw new Error("vpoint_pay_email_message_sender_invalid");
  }
  const event: VPointPayEmailEvent = {
    ...options.parsed.event,
    schemaVersion: EVENT_SCHEMA_V2,
    sourceProvenance: {
      schemaVersion: "vpoint-pay-email-source-provenance-v2",
      delivery: options.parsed.delivery,
      storedMessageScope:
        options.parsed.delivery === "direct" ? "smtp-message" : "forwarded-rfc822-part",
      sourceVerification: "source_unverified",
      envelopeFrom,
      envelopeTo,
      messageFrom: VPOINT_PAY_SENDER,
      outerMessageSha256: options.parsed.outerMessageSha256,
      // EmailEvent exposes the SMTP envelope and raw MIME, but no trusted SPF/DKIM result.
      authenticationProvenance: "not-exposed-by-cloudflare-email-event",
    },
  };
  const date = event.occurredAt.slice(0, 10).replaceAll("-", "/");
  const prefix = `raw/v-point-pay-email/${date}/${event.id}`;
  const rawKey = `${prefix}.eml`;
  const normalizedKey = `${prefix}.json`;
  const normalized = new TextEncoder().encode(JSON.stringify(event));
  const normalizedSha256 = await sha256Hex(normalized);
  return {
    event,
    raw,
    ...(options.parsed.transformerVersion === undefined
      ? {}
      : { transformerVersion: options.parsed.transformerVersion }),
    rawSha256: event.id,
    rawKey,
    normalized,
    normalizedSha256,
    normalizedKey,
    delivery: options.parsed.delivery,
    outerMessageSha256: options.parsed.outerMessageSha256,
  };
}

export async function storeVPointPayEmail(options: {
  bucket: R2Bucket;
  parsed: ParsedVPointPayEmail;
  envelopeFrom: string;
  envelopeTo: string;
  expectedRecipient: string;
}): Promise<StoredVPointPayEmail> {
  const { event, raw, rawKey, normalized, normalizedSha256, normalizedKey } =
    await prepareVPointPayEmail(options);
  const rawStorage = {
    bytes: raw,
    contentType: "message/rfc822",
    sha256: event.id,
    customMetadata: storageMetadata(event),
  };
  const normalizedStorage = {
    bytes: normalized,
    contentType: "application/json",
    sha256: normalizedSha256,
    customMetadata: storageMetadata(event),
  };
  const [existingRaw, existingNormalized] = await Promise.all([
    options.bucket.head(rawKey),
    options.bucket.head(normalizedKey),
  ]);
  if (existingRaw) assertExistingObject(existingRaw, rawStorage);
  if (existingNormalized) assertExistingObject(existingNormalized, normalizedStorage);
  const duplicate = existingRaw !== null && existingNormalized !== null;
  if (!duplicate) {
    // The normalized JSON is the terminal event-notification object. Persist
    // the source EML first so a JSON notification can never race a missing pair.
    if (!existingRaw) await putExpectedObject(options.bucket, rawKey, rawStorage);
    if (!existingNormalized) {
      await putExpectedObject(options.bucket, normalizedKey, normalizedStorage);
    }
  }
  return { event, rawKey, normalizedKey, duplicate };
}

interface ExpectedStoredObject {
  bytes: Uint8Array;
  contentType: string;
  sha256: string;
  customMetadata: Record<string, string>;
}

function storageMetadata(event: VPointPayEmailEvent): Record<string, string> {
  return {
    source: "v-point-pay-email",
    eventType: event.eventType,
    sha256: event.id,
    eventSchema: EVENT_SCHEMA_V2,
    delivery: event.sourceProvenance!.delivery,
    sourceVerification: "source_unverified",
  };
}

function putExpectedObject(
  bucket: R2Bucket,
  key: string,
  expected: ExpectedStoredObject,
): Promise<R2Object | null> {
  return bucket.put(key, expected.bytes, {
    httpMetadata: { contentType: expected.contentType },
    customMetadata: expected.customMetadata,
    sha256: expected.sha256,
  });
}

function assertExistingObject(object: R2Object, expected: ExpectedStoredObject): void {
  if (object.size !== expected.bytes.byteLength) {
    throw new Error("vpoint_pay_email_existing_object_size_mismatch");
  }
  if (object.httpMetadata?.contentType !== expected.contentType) {
    throw new Error("vpoint_pay_email_existing_object_content_type_mismatch");
  }
  if (!exactStringRecord(object.customMetadata, expected.customMetadata)) {
    throw new Error("vpoint_pay_email_existing_object_metadata_mismatch");
  }
  const nativeSha256 = object.checksums.sha256;
  if (!nativeSha256 || bytesToHex(new Uint8Array(nativeSha256)) !== expected.sha256) {
    throw new Error("vpoint_pay_email_existing_object_native_checksum_mismatch");
  }
}

function exactStringRecord(
  actual: Record<string, string> | undefined,
  expected: Record<string, string>,
): boolean {
  if (!actual) return false;
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  return (
    actualKeys.length === expectedKeys.length &&
    actualKeys.every((key, index) => key === expectedKeys[index] && actual[key] === expected[key])
  );
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function parseCandidate(
  raw: Uint8Array,
  depth: number,
  outerMessageSha256: string,
): Promise<ParsedVPointPayEmail | null> {
  const email = await PostalMime.parse(raw, {
    attachmentEncoding: "arraybuffer",
    rfc822Attachments: true,
    forceRfc822Attachments: true,
  });
  const direct = await normalize(email, raw, depth, outerMessageSha256);
  if (direct) return direct;
  if (depth >= MAX_RFC822_DEPTH) return null;
  for (const attachment of email.attachments) {
    if (attachment.mimeType.toLowerCase() !== "message/rfc822") continue;
    const content =
      typeof attachment.content === "string"
        ? new TextEncoder().encode(attachment.content)
        : new Uint8Array(attachment.content);
    const nested = await parseCandidate(content, depth + 1, outerMessageSha256);
    if (nested) return nested;
  }
  return null;
}

async function normalize(
  email: Email,
  raw: Uint8Array,
  depth: number,
  outerMessageSha256: string,
): Promise<ParsedVPointPayEmail | null> {
  const messageFrom = senderAddress(email);
  if (messageFrom !== VPOINT_PAY_SENDER) return null;
  const subject = email.subject?.trim() ?? "";
  const eventType = classifySubject(subject);
  if (!eventType || !email.text || !email.date) return null;
  const occurredAt = new Date(email.date);
  if (!Number.isFinite(occurredAt.getTime())) return null;
  const { fields, changed } = readNotice(eventType, email.text);
  const event: VPointPayEmailEvent = {
    schemaVersion: "vpoint-pay-email-event-v1",
    id: await sha256Hex(raw),
    sourceMessageId: email.messageId ?? null,
    occurredAt: occurredAt.toISOString(),
    eventType,
    subject,
    ...fields,
  };
  return {
    ...(changed ? { transformerVersion: NUMERIC_REVISION } : {}),
    event,
    raw,
    delivery: depth === 0 ? "direct" : "forwarded-rfc822",
    messageFrom,
    outerMessageSha256,
  };
}

export type VPointPayNoticeFields = Pick<
  VPointPayEmailEvent,
  "merchant" | "detail" | "amountYen" | "usedPoints" | "balanceYen"
>;

/**
 * What the decoded text of one notice states. `changed` tells whether a number
 * differs from what the frozen readers of `vpoint-pay-email-event-v2` stored.
 */
export function readNotice(
  eventType: VPointPayEmailEventType,
  decodedText: string,
): { fields: VPointPayNoticeFields; changed: boolean } {
  const text = normalizeText(decodedText);
  const amountLabel =
    eventType === "usage"
      ? "利用金額"
      : eventType === "charge"
        ? "チャージ金額"
        : eventType === "balance-addition"
          ? "加算額"
          : "利用金額";
  const balanceLabel =
    eventType === "charge"
      ? "チャージ後の残高"
      : eventType === "balance-addition"
        ? "加算後のプリペイド残高"
        : "利用後の残高";
  const lines = text.split("\n").map((line) => line.trim());
  const fields: VPointPayNoticeFields = {
    merchant: field(text, "利用先"),
    detail: field(text, eventType === "balance-addition" ? "加算方法" : "取引内容"),
    amountYen: numericField(lines, amountLabel, "yen"),
    usedPoints: numericField(lines, "内、利用Vポイント数", "points"),
    balanceYen: numericField(lines, balanceLabel, "yen", BALANCE_HEADINGS[eventType]),
  };
  // The normalized fields and transformation version enter the sealed
  // terminal digest. Compare exactly what JSON would store, including null
  // for non-finite inputs, so unchanged v2 mail remains byte-identical.
  const previous = [
    previousYenField(text, amountLabel),
    previousPointsField(text, "内、利用Vポイント数"),
    previousYenField(text, balanceLabel),
  ];
  const changed =
    JSON.stringify(previous) !==
    JSON.stringify([fields.amountYen, fields.usedPoints, fields.balanceYen]);
  return { fields, changed };
}

export function canonicalMailbox(value: string): string | null {
  const canonical = value.trim().toLowerCase();
  return canonical.length > 0 && canonical.length <= 320 && /^[^\s@]+@[^\s@]+$/u.test(canonical)
    ? canonical
    : null;
}

function senderAddress(email: Email): string | null {
  const address = email.from && "address" in email.from ? email.from.address : undefined;
  return address?.trim().toLowerCase() ?? null;
}

/** The subject text of each notice Kogane asks Fumi for; declined uses are not asked for. */
export const OFFERED_NOTICE_SUBJECTS = {
  usage: "ご利用のお知らせ",
  charge: "チャージ受付のお知らせ",
  "balance-addition": "プリペイド残高加算のお知らせ",
} as const;
export type OfferedNoticeType = keyof typeof OFFERED_NOTICE_SUBJECTS;

export function offeredNoticeType(subject: string): OfferedNoticeType | null {
  const types = Object.keys(OFFERED_NOTICE_SUBJECTS) as OfferedNoticeType[];
  return types.find((type) => subject.includes(OFFERED_NOTICE_SUBJECTS[type])) ?? null;
}

function classifySubject(subject: string): VPointPayEmailEventType | null {
  const offered = offeredNoticeType(subject);
  if (offered) return offered;
  if (
    subject.includes("ご利用不可のお知らせ") ||
    subject.includes("カードがご利用頂けませんでした")
  )
    return "declined";
  return null;
}

function normalizeText(value: string): string {
  return value
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("：", ":")
    .replaceAll("Ｖ", "V")
    .replaceAll("　", " ");
}

function field(text: string, label: string): string | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = text.match(new RegExp(`(?:◇\\s*)?${escaped}\\s*:\\s*([^\\n]+)`, "u"));
  const value = match?.[1]?.trim();
  return value && value.length > 0 ? value : null;
}

// Usage and charge notices state the balance under a heading of its own, with a
// blank line before the value; a balance addition uses a labelled field instead.
const BALANCE_HEADINGS: Partial<Record<VPointPayEmailEventType, string>> = {
  usage: "＜ご利用後の残高＞",
  charge: "＜チャージ後の残高＞",
};

// A field has one value. Count a duplicate even when one of its values is
// blank. A substring match can otherwise borrow the next labelled amount,
// or turn a decimal, bad grouping or a second number into a different value.
function numericField(
  lines: readonly string[],
  label: string,
  kind: "yen" | "points",
  heading?: string,
): number | null {
  let value: string | undefined;
  for (const [index, line] of lines.entries()) {
    if (line === heading) {
      if (value !== undefined) return null;
      value = lines.slice(index + 1).find((next) => next !== "") ?? "";
      continue;
    }
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().replace(/^◇\s*/u, "");
    const fieldValue = line.slice(separator + 1).trim();
    if (kind === "points" && (key === `（${label}` || key === `(${label}`)) {
      if (value !== undefined) return null;
      const end = key.startsWith("（") ? "）" : ")";
      value = fieldValue.endsWith(end) ? fieldValue.slice(0, -1).trim() : "";
    } else if (key === label || key === `ご${label}`) {
      if (value !== undefined) return null;
      value = fieldValue;
    }
  }
  const match = value?.match(/^(-?(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+))\s*(円|ポイント)$/u);
  if (!match?.[1] || match[2] !== (kind === "points" ? "ポイント" : "円")) return null;
  const amount = Number(match[1].replaceAll(",", ""));
  return Number.isSafeInteger(amount) ? amount : null;
}

// These frozen readers only identify byte-compatible v2 redeliveries.
// Their permissive results must never supply a new observation.
function previousYenField(text: string, label: string): number | null {
  const value = field(text, label);
  if (!value) return null;
  const match = value.match(/(-?[0-9,]+)\s*円/u);
  return match?.[1] ? Number(match[1].replaceAll(",", "")) : null;
}

function previousPointsField(text: string, label: string): number | null {
  const value = field(text, label);
  if (!value) return null;
  const match = value.match(/(-?[0-9,]+)\s*ポイント/u);
  return match?.[1] ? Number(match[1].replaceAll(",", "")) : null;
}

function toBytes(raw: ArrayBuffer | Uint8Array): Uint8Array {
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}
