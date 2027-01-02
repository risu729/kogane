import { VPOINT_EMAIL_SUBJECT } from "./email";
import { OFFERED_NOTICE_SUBJECTS, VPOINT_PAY_SENDER } from "./vpoint-pay-notice";

export const FUMI_PLUGIN_ID = "kogane-vpoint-otp";
export const FUMI_MANIFEST_VERSION = "1.1.0";
const OTP_MATCH = `subject == ${JSON.stringify(VPOINT_EMAIL_SUBJECT)}`;
// A declined use is left to Fumi's own rules: it needs the owner's attention.
const PAY_NOTICE_MATCH = `from == ${JSON.stringify(VPOINT_PAY_SENDER)} && (${Object.values(
  OFFERED_NOTICE_SUBJECTS,
)
  .map((part) => `subject.contains(${JSON.stringify(part)})`)
  .join(" || ")})`;
const MANIFEST_BASE = {
  schemaVersion: 1,
  pluginId: FUMI_PLUGIN_ID,
} as const;
export const FUMI_MANIFEST_JSON = JSON.stringify({
  ...MANIFEST_BASE,
  version: FUMI_MANIFEST_VERSION,
  protocol: "fumi-offer-v1",
  mode: "exclusive",
  inputFields: ["subject", "from"],
  offerInputFields: ["from", "subject", "envelope", "text", "authenticatedDomain"],
  capabilities: ["offer"],
  match: `(${OTP_MATCH}) || (${PAY_NOTICE_MATCH})`,
});
/**
 * The exact bytes of manifest 1.0.0. Fumi pins 1.1.0 only after two of its
 * scheduled reads, so an authentication code offered in between still carries
 * this pin and must not be rejected.
 */
export const FUMI_PREVIOUS_MANIFEST_VERSION = "1.0.0";
export const FUMI_PREVIOUS_MANIFEST_JSON = JSON.stringify({
  ...MANIFEST_BASE,
  version: FUMI_PREVIOUS_MANIFEST_VERSION,
  protocol: "fumi-offer-v1",
  mode: "exclusive",
  inputFields: ["subject"],
  offerInputFields: ["subject", "envelope", "text"],
  capabilities: ["offer"],
  match: OTP_MATCH,
});

/**
 * What Fumi offers. It is dropping `requestSha256`, `manifestSha256` and
 * `attempt` (ADR 0111, amendment 2027-01-02). Each is optional on its own, and
 * is checked when sent.
 */
export interface FumiOfferRequest {
  schemaVersion: 1;
  kind: "owner";
  operationId: string;
  /** Absent in the shorter form, where the operation id alone names the offer. */
  requestSha256?: string;
  attempt?: { generation: number; expiresAt: number };
  source: { eventId: string; rawSha256: string; receivedAt: string };
  pluginId: string;
  /** Information only: no offer is refused because of it. */
  manifestVersion: string;
  manifestSha256?: string;
  input: {
    subject?: string;
    from?: string;
    to?: string;
    hasAttachments?: boolean;
    envelope?: { from: string; to: string; receivedAt: string };
    text?: string;
    /** The From domain Fumi reports as authenticated at receipt, or null. */
    authenticatedDomain?: string | null;
  };
}
/**
 * An offer after its checks. `bodySha256` is `fumiRequestSha256` of what was
 * sent, computed here: equal to `requestSha256` when that is sent, and the same
 * for every retry of a body.
 */
export type ParsedFumiOffer = FumiOfferRequest & { bodySha256: string };
export interface FumiReceiptRequest {
  schemaVersion: 1;
  operationId: string;
  requestSha256?: string;
}
export interface FumiReceipt extends FumiReceiptRequest {
  result: "handled" | "not_applicable" | "retryable_error" | "rejected" | "uncertain" | "not_found";
}

const encoder = new TextEncoder();
const digestPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  if (Object.keys(value).some((key) => !keys.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}
function invalid() {
  return new Error("Invalid Fumi owner request");
}
function text(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= maximum &&
    encoder.encode(value).byteLength <= maximum
  );
}
function optionalDigest(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && digestPattern.test(value));
}
export function canonicalJson(value: unknown): string {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, canonical((item as Record<string, unknown>)[key])]),
      );
    return item;
  };
  return JSON.stringify(canonical(value));
}
export async function sha256(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
export async function fumiRequestSha256(
  request: Omit<FumiOfferRequest, "requestSha256"> | FumiOfferRequest,
): Promise<string> {
  const { attempt: _attempt, ...body } = request;
  const withoutHash = Object.fromEntries(
    Object.entries(body).filter(([key]) => key !== "requestSha256"),
  );
  return sha256(canonicalJson(withoutHash));
}
export function parseFumiReceiptRequest(value: unknown): FumiReceiptRequest {
  const item = record(value, ["schemaVersion", "operationId", "requestSha256"]);
  if (
    item["schemaVersion"] !== 1 ||
    typeof item["operationId"] !== "string" ||
    !digestPattern.test(item["operationId"]) ||
    !optionalDigest(item["requestSha256"])
  )
    throw invalid();
  return item as unknown as FumiReceiptRequest;
}
export async function parseFumiOffer(value: unknown): Promise<ParsedFumiOffer> {
  const item = record(value, [
    "schemaVersion",
    "kind",
    "operationId",
    "requestSha256",
    "attempt",
    "source",
    "pluginId",
    "manifestVersion",
    "manifestSha256",
    "input",
  ]);
  parseFumiReceiptRequest({
    schemaVersion: item["schemaVersion"],
    operationId: item["operationId"],
    requestSha256: item["requestSha256"],
  });
  const source = record(item["source"], ["eventId", "rawSha256", "receivedAt"]);
  if (item["attempt"] !== undefined) {
    const attempt = record(item["attempt"], ["generation", "expiresAt"]);
    if (
      !Number.isSafeInteger(attempt["generation"]) ||
      (attempt["generation"] as number) < 0 ||
      !Number.isSafeInteger(attempt["expiresAt"])
    )
      throw invalid();
  }
  const input = record(item["input"], [
    "subject",
    "from",
    "to",
    "hasAttachments",
    "envelope",
    "text",
    "authenticatedDomain",
  ]);
  if (
    item["kind"] !== "owner" ||
    !text(item["pluginId"], 64) ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(item["pluginId"]) ||
    !text(item["manifestVersion"], 64) ||
    !versionPattern.test(item["manifestVersion"]) ||
    !optionalDigest(item["manifestSha256"]) ||
    !text(source["eventId"], 64) ||
    !digestPattern.test(source["eventId"]) ||
    !text(source["rawSha256"], 64) ||
    !digestPattern.test(source["rawSha256"]) ||
    !validTime(source["receivedAt"])
  )
    throw invalid();
  for (const field of ["subject", "from", "to"] as const) {
    if (input[field] !== undefined && !text(input[field], 4096)) throw invalid();
  }
  if (
    (input["text"] !== undefined && !text(input["text"], 16 * 1024)) ||
    (input["hasAttachments"] !== undefined && typeof input["hasAttachments"] !== "boolean")
  )
    throw invalid();
  const domain = input["authenticatedDomain"];
  if (domain !== undefined && domain !== null && !text(domain, 255)) throw invalid();
  if (input["envelope"] !== undefined) {
    const envelope = record(input["envelope"], ["from", "to", "receivedAt"]);
    if (
      !text(envelope["from"], 320) ||
      !text(envelope["to"], 320) ||
      !validTime(envelope["receivedAt"]) ||
      envelope["receivedAt"] !== source["receivedAt"]
    )
      throw invalid();
  }
  const request = item as unknown as FumiOfferRequest;
  const bodySha256 = await fumiRequestSha256(request);
  if (request.requestSha256 !== undefined && request.requestSha256 !== bodySha256) throw invalid();
  return { ...request, bodySha256 };
}
/** Whether the offer is for this owner and a manifest digest it names, if any, is accepted. */
export async function acceptedManifest(
  request: Pick<FumiOfferRequest, "pluginId" | "manifestSha256">,
): Promise<boolean> {
  if (request.pluginId !== FUMI_PLUGIN_ID) return false;
  return (
    request.manifestSha256 === undefined ||
    request.manifestSha256 === (await sha256(FUMI_MANIFEST_JSON)) ||
    request.manifestSha256 === (await sha256(FUMI_PREVIOUS_MANIFEST_JSON))
  );
}
export function validTime(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
/**
 * An attempt that Fumi sent is still open. An offer without one has no deadline:
 * a repeat of the same operation gets the stored answer.
 */
export function freshAttempt({ attempt }: Pick<FumiOfferRequest, "attempt">, now: number): boolean {
  return attempt === undefined || (attempt.expiresAt > now && attempt.expiresAt <= now + 10_000);
}
/** The answer in the form of the request: the digest is returned only when it was sent. */
export function receipt(request: FumiReceiptRequest, result: FumiReceipt["result"]): FumiReceipt {
  const { operationId, requestSha256 } = request;
  return {
    schemaVersion: 1,
    operationId,
    ...(requestSha256 === undefined ? {} : { requestSha256 }),
    result,
  };
}
