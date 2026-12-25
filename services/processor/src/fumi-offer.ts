// The offer protocol Fumi speaks to a mail owner (`fumi-offer-v1`): the strict
// request envelope, its digest and the receipt. Shared by the login-notice owner
// (ADR 0140) and the card-use notice receiver (ADR 0158).

export type OwnerResult =
  | "handled"
  | "not_applicable"
  | "retryable_error"
  | "rejected"
  | "uncertain"
  | "not_found";
export interface OwnerReceipt {
  schemaVersion: 1;
  operationId: string;
  requestSha256: string;
  result: OwnerResult;
}
export interface ReceiptRequest {
  schemaVersion: 1;
  operationId: string;
  requestSha256: string;
}
export interface FumiOffer extends ReceiptRequest {
  kind: "owner";
  attempt: { generation: number; expiresAt: number };
  source: { eventId: string; rawSha256: string; receivedAt: string };
  pluginId: string;
  manifestVersion: string;
  manifestSha256: string;
  input: {
    from?: string;
    subject?: string;
    text?: string;
    authenticatedDomain?: string | null;
    [key: string]: unknown;
  };
}

const encoder = new TextEncoder();
const DIGEST = /^[a-f0-9]{64}$/u;
const VERSION = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const PLUGIN = /^[a-z][a-z0-9-]{0,63}$/u;

function invalid(): Error {
  return new Error("invalid_fumi_owner_request");
}
function object(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  if (keys && Object.keys(value).some((key) => !keys.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}
function bounded(value: unknown, maximum: number): value is string {
  return typeof value === "string" && encoder.encode(value).byteLength <= maximum;
}
function isoTime(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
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
export async function sha256Hex(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
/** Fumi's request digest: the canonical request without `attempt` and the digest itself. */
export async function ownerRequestSha256(request: Record<string, unknown>): Promise<string> {
  const body = Object.fromEntries(
    Object.entries(request).filter(([key]) => key !== "attempt" && key !== "requestSha256"),
  );
  return sha256Hex(canonicalJson(body));
}

export function parseReceiptRequest(value: unknown): ReceiptRequest {
  const item = object(value, ["schemaVersion", "operationId", "requestSha256"]);
  if (
    item["schemaVersion"] !== 1 ||
    typeof item["operationId"] !== "string" ||
    !DIGEST.test(item["operationId"]) ||
    typeof item["requestSha256"] !== "string" ||
    !DIGEST.test(item["requestSha256"])
  )
    throw invalid();
  return item as unknown as ReceiptRequest;
}

/**
 * The envelope is strict; `input` keeps keys it does not know (ADR 0140
 * decision 3), so a field Fumi adds cannot turn every notice into an owner
 * failure. The digest covers whatever was sent.
 */
export async function parseFumiOffer(value: unknown): Promise<FumiOffer> {
  const item = object(value, [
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
  parseReceiptRequest({
    schemaVersion: item["schemaVersion"],
    operationId: item["operationId"],
    requestSha256: item["requestSha256"],
  });
  const source = object(item["source"], ["eventId", "rawSha256", "receivedAt"]);
  const attempt = object(item["attempt"], ["generation", "expiresAt"]);
  const input = object(item["input"]);
  if (
    item["kind"] !== "owner" ||
    typeof item["pluginId"] !== "string" ||
    !PLUGIN.test(item["pluginId"]) ||
    typeof item["manifestVersion"] !== "string" ||
    !VERSION.test(item["manifestVersion"]) ||
    typeof item["manifestSha256"] !== "string" ||
    !DIGEST.test(item["manifestSha256"]) ||
    typeof source["eventId"] !== "string" ||
    !DIGEST.test(source["eventId"]) ||
    typeof source["rawSha256"] !== "string" ||
    !DIGEST.test(source["rawSha256"]) ||
    !isoTime(source["receivedAt"]) ||
    !Number.isSafeInteger(attempt["generation"]) ||
    (attempt["generation"] as number) < 0 ||
    !Number.isSafeInteger(attempt["expiresAt"])
  )
    throw invalid();
  for (const field of ["from", "subject"] as const)
    if (input[field] !== undefined && !bounded(input[field], 4096)) throw invalid();
  if (input["text"] !== undefined && !bounded(input["text"], 16 * 1024)) throw invalid();
  const domain = input["authenticatedDomain"];
  if (domain !== undefined && domain !== null && !bounded(domain, 255)) throw invalid();
  if ((await ownerRequestSha256(item)) !== item["requestSha256"]) throw invalid();
  return item as unknown as FumiOffer;
}

export function receiptOf(request: ReceiptRequest, result: OwnerResult): OwnerReceipt {
  return {
    schemaVersion: 1,
    operationId: request.operationId,
    requestSha256: request.requestSha256,
    result,
  };
}
