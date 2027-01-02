// V Point Pay notices offered by Fumi, against the real session object and R2
// (ADR 0115, amendment 2026-12-23). All mail content is synthetic.
import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { maskRandomTokens } from "../../../packages/application/test/random-tokens";
import { readTerminal } from "../../../packages/collection/src/index";
import {
  FUMI_MANIFEST_JSON,
  FUMI_MANIFEST_VERSION,
  FUMI_PLUGIN_ID,
  FUMI_PREVIOUS_MANIFEST_JSON,
  FUMI_PREVIOUS_MANIFEST_VERSION,
  fumiRequestSha256,
  sha256,
  type FumiOfferRequest,
} from "../src/fumi-offer";
import type { VPointSession } from "../src/session";

const TEXT = [
  "◇利用先：SYNTHETIC SHOP",
  "◇取引内容：ショッピング",
  "◇利用金額：1,200円",
  "（内、利用Vポイント数：200ポイント）",
  "",
  "＜ご利用後の残高＞",
  "",
  "3,400円",
].join("\r\n");
const stubs: DurableObjectStub<VPointSession>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stub of stubs.splice(0))
    await runInDurableObject(stub, async (_instance, state) => state.storage.deleteAll());
});
function session() {
  const stub = env.VPOINT_SESSION.get(env.VPOINT_SESSION.newUniqueId());
  stubs.push(stub);
  return stub;
}
async function seal(request: FumiOfferRequest): Promise<FumiOfferRequest> {
  return { ...request, requestSha256: await fumiRequestSha256(request) };
}
async function offer(
  input: Partial<FumiOfferRequest["input"]> = {},
  envelope: { from?: string; to?: string } = {},
): Promise<FumiOfferRequest> {
  const receivedAt = new Date().toISOString();
  return seal({
    schemaVersion: 1,
    kind: "owner",
    operationId: await sha256(crypto.randomUUID()),
    requestSha256: "",
    attempt: { generation: 1, expiresAt: Date.now() + 5000 },
    source: {
      eventId: "b".repeat(64),
      rawSha256: await sha256(crypto.randomUUID()),
      receivedAt,
    },
    pluginId: FUMI_PLUGIN_ID,
    manifestVersion: FUMI_MANIFEST_VERSION,
    manifestSha256: await sha256(FUMI_MANIFEST_JSON),
    input: {
      from: "info@prepaid.smbc-card.com",
      subject: "【VポイントPay】ご利用のお知らせ",
      text: TEXT,
      envelope: {
        from: "bounce@prepaid.smbc-card.com",
        to: env.VPOINT_PAY_EMAIL_RECIPIENT,
        receivedAt,
        ...envelope,
      },
      authenticatedDomain: "prepaid.smbc-card.com",
      ...input,
    },
  });
}
const status = ({ operationId, requestSha256 }: FumiOfferRequest) => ({
  schemaVersion: 1 as const,
  operationId,
  requestSha256,
});
async function stored(request: Pick<FumiOfferRequest, "source">) {
  const read = await readTerminal(env.DATA, "v-point-pay-email", request.source.rawSha256);
  return read.outcome === "found" ? read.manifest : null;
}
async function artifact(request: FumiOfferRequest, key: string): Promise<Record<string, unknown>> {
  const found = (await stored(request))?.artifacts.find((entry) => entry.artifactKey === key);
  const object = found && (await env.DATA.get(found.storageRef.key));
  if (!object) throw new Error("artifact_missing");
  return object.json();
}

it("stores an offered notice before it answers handled, and answers the same after eviction", async () => {
  const stub = session();
  const request = await offer();
  expect((await stub.fumiOffer(request)).result).toBe("handled");
  const manifest = await stored(request);
  expect(manifest).toMatchObject({
    source: "v-point-pay-email",
    producer: "collector-v-point-pay-email",
    providerOutcome: "success",
    acquisitionSessionRef: `email-${request.source.rawSha256}`,
    startedAt: request.source.receivedAt,
    artifacts: [
      { artifactKey: "fumi-offer-input.json", role: "collector_derived" },
      { artifactKey: "normalized-event.json", role: "collector_derived" },
    ],
  });
  expect(manifest?.transformations).toHaveLength(2);
  expect(manifest?.transformations).toContainEqual(
    expect.objectContaining({
      stepKind: "extracted",
      transformerVersion: "vpoint-pay-email-event-v2.1",
      inputArtifactKeys: ["fumi-offer-input.json"],
      outputArtifactKey: "normalized-event.json",
    }),
  );
  expect(await artifact(request, "fumi-offer-input.json")).toEqual({
    schemaVersion: "vpoint-pay-fumi-offer-input-v1",
    manifestVersion: "1.1.0",
    source: request.source,
    input: request.input,
  });
  expect(await artifact(request, "normalized-event.json")).toEqual({
    schemaVersion: "vpoint-pay-email-event-v2",
    id: request.source.rawSha256,
    sourceMessageId: null,
    occurredAt: request.source.receivedAt,
    eventType: "usage",
    subject: "【VポイントPay】ご利用のお知らせ",
    merchant: "SYNTHETIC SHOP",
    detail: "ショッピング",
    amountYen: 1200,
    usedPoints: 200,
    balanceYen: 3400,
    sourceProvenance: {
      schemaVersion: "vpoint-pay-email-source-provenance-v3",
      delivery: "fumi-offer",
      storedMessageScope: "fumi-offer-input",
      sourceVerification: "sender_domain_authenticated",
      authenticationProvenance: "fumi-authenticated-domain",
      authenticatedDomain: "prepaid.smbc-card.com",
      envelopeFrom: "bounce@prepaid.smbc-card.com",
      envelopeTo: env.VPOINT_PAY_EMAIL_RECIPIENT,
      messageFrom: "info@prepaid.smbc-card.com",
      outerMessageSha256: request.source.rawSha256,
      fumiEventId: request.source.eventId,
      occurredAtBasis: "fumi-received-at",
    },
  });
  await evictDurableObject(stub);
  expect((await stub.fumiReceipt(status(request))).result).toBe("handled");
  const expired = { ...request, attempt: { generation: 2, expiresAt: 0 } };
  expect((await stub.fumiOffer(expired)).result).toBe("handled");
  const changed = await seal({ ...request, input: { ...request.input, text: "changed" } });
  expect((await stub.fumiOffer(changed)).result).toBe("rejected");
});

it("reads the charge and balance-addition notices", async () => {
  const stub = session();
  for (const [subject, text, eventType] of [
    [
      "【VポイントPay】チャージ受付のお知らせ",
      "◇チャージ金額：5,000円\n\n＜チャージ後の残高＞\n\n8,400円",
      "charge",
    ],
    [
      "【VポイントPay】プリペイド残高加算のお知らせ",
      "◇加算額：700円\n◇加算後のプリペイド残高：9,100円",
      "balance-addition",
    ],
  ] as const) {
    const request = await offer({ subject, text });
    expect((await stub.fumiOffer(request)).result).toBe("handled");
    const event = await artifact(request, "normalized-event.json");
    expect(event["eventType"]).toBe(eventType);
    expect(event["amountYen"]).toBe(eventType === "charge" ? 5000 : 700);
    expect(event["balanceYen"]).toBe(eventType === "charge" ? 8400 : 9100);
  }
});

it("leaves every other mail to Fumi's rules and stores nothing", async () => {
  const stub = session();
  for (const [name, request] of Object.entries({
    unverified: await offer({ authenticatedDomain: null }),
    "another domain": await offer({ authenticatedDomain: "example.invalid" }),
    "another sender": await offer({ from: "info@example.invalid" }),
    "relayed copy": await offer({}, { to: "synthetic-other@example.invalid" }),
    "no envelope sender": await offer({}, { from: "" }),
    "declined use": await offer({ subject: "【VポイントPay】ご利用不可のお知らせ" }),
    "no amount": await offer({ text: "◇利用先：SYNTHETIC SHOP" }),
    "negative amount": await offer({ text: "◇利用金額：-1円" }),
    "negative balance": await offer({ text: "◇利用金額：1円\n＜ご利用後の残高＞\n-1円" }),
    "long merchant": await offer({ text: `◇利用先：${"x".repeat(2001)}\n◇利用金額：1円` }),
    "control character in merchant": await offer({ text: "◇利用先：A\u001bB\n◇利用金額：1円" }),
    "control character in detail": await offer({ text: "◇取引内容：A\u0000B\n◇利用金額：1円" }),
    "long subject": await offer({ subject: `ご利用のお知らせ${"x".repeat(500)}` }),
    "control character in subject": await offer({ subject: "ご利用のお知らせ\u0007" }),
    "control character in sender": await offer({}, { from: "a\u0001@prepaid.smbc-card.com" }),
  })) {
    expect((await stub.fumiOffer(request)).result, name).toBe("not_applicable");
    expect((await stub.fumiReceipt(status(request))).result, name).toBe("not_applicable");
    expect(await stored(request), name).toBeNull();
  }
});

it("asks for a retry when DATA refuses the write, then stores the same offer", async () => {
  const stub = session();
  const request = await offer();
  const lines: string[] = [];
  for (const level of ["log", "error"] as const)
    vi.spyOn(console, level).mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
  const put = vi.spyOn(env.DATA, "put").mockRejectedValue(new Error("synthetic_refusal"));
  expect((await stub.fumiOffer(request)).result).toBe("retryable_error");
  expect((await stub.fumiReceipt(status(request))).result).toBe("not_found");
  expect(await stored(request)).toBeNull();
  put.mockRestore();
  expect((await stub.fumiOffer(request)).result).toBe("handled");
  expect(await stored(request)).not.toBeNull();
  const text = maskRandomTokens(lines.join("\n"));
  expect(text).toContain('"reason":"store_failed","storeReason":"object_put_failed"');
  for (const value of ["SYNTHETIC SHOP", "1,200", "1200", env.VPOINT_PAY_EMAIL_RECIPIENT])
    expect(text).not.toContain(value);
});

it("keeps one run per message: a lost answer repeats it and a changed input conflicts", async () => {
  const stub = session();
  const request = await offer();
  expect((await stub.fumiOffer(request)).result).toBe("handled");
  const digest = JSON.stringify(await stored(request));
  // The terminal was written but its receipt was lost.
  await runInDurableObject(stub, async (_instance, state) => state.storage.deleteAll());
  expect((await stub.fumiOffer(request)).result).toBe("handled");
  const other = await seal({
    ...request,
    operationId: await sha256(crypto.randomUUID()),
    source: { ...request.source, eventId: "f".repeat(64) },
  });
  expect((await stub.fumiOffer(other)).result).toBe("handled");
  expect(JSON.stringify(await stored(request))).toBe(digest);
});

it("stores a notice offered without digests or an attempt, once per operation", async () => {
  const stub = session();
  const {
    requestSha256: _digest,
    attempt: _attempt,
    manifestSha256: _pin,
    ...short
  } = await offer();
  const { schemaVersion, operationId } = short;
  const handled = { schemaVersion, operationId, result: "handled" };
  expect(await stub.fumiOffer(short)).toStrictEqual(handled);
  const digest = JSON.stringify(await stored(short));
  expect(await stub.fumiOffer(short)).toStrictEqual(handled);
  expect(await stub.fumiReceipt({ schemaVersion, operationId })).toStrictEqual(handled);
  expect(JSON.stringify(await stored(short))).toBe(digest);
});

it("does not store on an expired attempt or an unknown manifest pin", async () => {
  const stub = session();
  const fresh = await offer();
  const expired = { ...fresh, attempt: { generation: 1, expiresAt: Date.now() - 1 } };
  expect((await stub.fumiOffer(expired)).result).toBe("retryable_error");
  const unpinned = await seal({ ...(await offer()), manifestSha256: "0".repeat(64) });
  expect((await stub.fumiOffer(unpinned)).result).toBe("rejected");
  // The previous pin never offered these fields, but it is still a valid pin.
  const { from: _from, authenticatedDomain: _domain, ...previousInput } = fresh.input;
  const previous = await seal({
    ...(await offer()),
    manifestVersion: FUMI_PREVIOUS_MANIFEST_VERSION,
    manifestSha256: await sha256(FUMI_PREVIOUS_MANIFEST_JSON),
    source: fresh.source,
    input: previousInput,
  });
  expect((await stub.fumiOffer(previous)).result).toBe("not_applicable");
  for (const request of [expired, unpinned, previous]) expect(await stored(request)).toBeNull();
});
