import { describe, expect, test } from "bun:test";
import {
  FUMI_MANIFEST_JSON,
  FUMI_MANIFEST_VERSION,
  FUMI_PLUGIN_ID,
  FUMI_PREVIOUS_MANIFEST_JSON,
  acceptedManifest,
  fumiRequestSha256,
  freshAttempt,
  parseFumiOffer,
  parseFumiReceiptRequest,
  receipt,
  sha256,
  type FumiOfferRequest,
} from "../src/fumi-offer";
import { VPOINT_EMAIL_SUBJECT } from "../src/email";

type SealedOffer = FumiOfferRequest & { requestSha256: string };
async function request(): Promise<SealedOffer> {
  const receivedAt = new Date().toISOString();
  const value: SealedOffer = {
    schemaVersion: 1,
    kind: "owner",
    operationId: "a".repeat(64),
    requestSha256: "",
    attempt: { generation: 1, expiresAt: Date.now() + 5000 },
    source: { eventId: "b".repeat(64), rawSha256: "c".repeat(64), receivedAt },
    pluginId: FUMI_PLUGIN_ID,
    manifestVersion: FUMI_MANIFEST_VERSION,
    manifestSha256: await sha256(FUMI_MANIFEST_JSON),
    input: {
      subject: VPOINT_EMAIL_SUBJECT,
      envelope: {
        from: "provider@example.invalid",
        to: "synthetic-otp@example.invalid",
        receivedAt,
      },
      text: "1234",
    },
  };
  value.requestSha256 = await fumiRequestSha256(value);
  return value;
}
describe("Fumi owner protocol", () => {
  test("pins owner-maintained metadata matching and explicit body/envelope disclosure", () => {
    expect(JSON.parse(FUMI_MANIFEST_JSON)).toMatchObject({
      protocol: "fumi-offer-v1",
      version: "1.1.0",
      inputFields: ["subject", "from"],
      offerInputFields: ["from", "subject", "envelope", "text", "authenticatedDomain"],
      capabilities: ["offer"],
      mode: "exclusive",
    });
  });
  test("asks for the three V Point Pay notices with a figure and leaves a declined use", () => {
    const { match } = JSON.parse(FUMI_MANIFEST_JSON) as { match: string };
    expect(match).toBe(
      '(subject == "Vポイントサイト認証コードのお知らせ") || ' +
        '(from == "info@prepaid.smbc-card.com" && (subject.contains("ご利用のお知らせ") || ' +
        'subject.contains("チャージ受付のお知らせ") || ' +
        'subject.contains("プリペイド残高加算のお知らせ")))',
    );
  });
  test("accepts the current digest, the exact previous one or none, and no other", async () => {
    // The bytes Fumi pinned from the deployed 1.0.0 owner.
    expect(await sha256(FUMI_PREVIOUS_MANIFEST_JSON)).toBe(
      "e50300a359c2e5a8316fa06b4d0a90ec5c27b4edb60f365de2fb76a7efc4c122",
    );
    const pluginId = FUMI_PLUGIN_ID;
    for (const json of [FUMI_MANIFEST_JSON, FUMI_PREVIOUS_MANIFEST_JSON])
      expect(await acceptedManifest({ pluginId, manifestSha256: await sha256(json) })).toBe(true);
    expect(await acceptedManifest({ pluginId })).toBe(true);
    expect(await acceptedManifest({ pluginId, manifestSha256: "0".repeat(64) })).toBe(false);
    expect(await acceptedManifest({ pluginId: "another-owner" })).toBe(false);
  });
  test("reads an offer without any of the fields Fumi is dropping, and checks those it sends", async () => {
    const { requestSha256, ...sealed } = await request();
    const { attempt, manifestSha256, ...short } = sealed;
    const shortDigest = await fumiRequestSha256(short);
    // The digest covers the body, so only a missing manifest digest changes it.
    for (const [body, bodySha256] of [
      [short, shortDigest],
      [{ ...short, attempt }, shortDigest],
      [{ ...short, requestSha256: shortDigest }, shortDigest],
      // A body Fumi stored before its change and sends again after it.
      [{ ...short, manifestSha256 }, requestSha256],
      [sealed, requestSha256],
    ] as const)
      expect(await parseFumiOffer(body)).toEqual({ ...body, bodySha256 });
    for (const wrong of [
      { ...short, requestSha256 },
      { ...short, requestSha256: null },
      { ...short, manifestSha256: "short" },
      { ...short, attempt: null },
      { ...short, attempt: { generation: -1, expiresAt: 1 } },
      { ...short, attempt: { generation: 1 } },
      { ...short, bodySha256: shortDigest },
    ])
      await expect(parseFumiOffer(wrong)).rejects.toThrow("Invalid Fumi owner request");
  });
  test("answers in the form of the request", () => {
    const short = { schemaVersion: 1, operationId: "a".repeat(64) } as const;
    const sealed = { ...short, requestSha256: "b".repeat(64) };
    for (const request of [short, sealed])
      expect(receipt(parseFumiReceiptRequest(request), "handled")).toStrictEqual({
        ...request,
        result: "handled",
      });
  });
  test("reads a verified sender domain, null, and refuses any other shape", async () => {
    const value = await request();
    for (const [domain, valid] of [
      ["prepaid.smbc-card.com", true],
      [null, true],
      [1, false],
      ["x".repeat(256), false],
    ] as const) {
      const changed = {
        ...value,
        input: { ...value.input, authenticatedDomain: domain as string | null },
      };
      changed.requestSha256 = await fumiRequestSha256(changed);
      if (valid) expect(await parseFumiOffer(changed)).toMatchObject(changed);
      else await expect(parseFumiOffer(changed)).rejects.toThrow("Invalid Fumi owner request");
    }
  });
  test("hashes canonical immutable inputs while generation/expiry stay outside the digest", async () => {
    const value = await request();
    expect(await parseFumiOffer(value)).toMatchObject(value);
    expect(await fumiRequestSha256({ ...value, attempt: { generation: 10, expiresAt: 0 } })).toBe(
      value.requestSha256,
    );
    expect(await fumiRequestSha256({ ...value, input: { ...value.input, text: "5678" } })).not.toBe(
      value.requestSha256,
    );
    await expect(
      parseFumiOffer({ ...value, input: { ...value.input, text: "5678" } }),
    ).rejects.toThrow("Invalid Fumi owner request");
  });
  test("rejects unknown fields, invalid envelope time and excessive disclosures", async () => {
    const value = await request();
    for (const changed of [
      { ...value, url: "https://untrusted.invalid" },
      { ...value, input: { ...value.input, text: "x".repeat(16385) } },
      {
        ...value,
        input: { ...value.input, envelope: { ...value.input.envelope, receivedAt: "invalid" } },
      },
    ]) {
      await expect(parseFumiOffer(changed)).rejects.toThrow("Invalid Fumi owner request");
    }
  });
  test("bounds attempt expiry without extending a stale generation", async () => {
    const value = await request(),
      now = Date.now();
    expect(freshAttempt(value, now)).toBe(true);
    expect(freshAttempt({ attempt: { generation: 1, expiresAt: now } }, now)).toBe(false);
    expect(freshAttempt({ attempt: { generation: 1, expiresAt: now + 10001 } }, now)).toBe(false);
    expect(freshAttempt({}, now)).toBe(true);
  });
});
