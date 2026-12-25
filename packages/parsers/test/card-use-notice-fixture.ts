// Synthetic card-use notices in the shape of the two issuers' mails. No card,
// shop, amount, address or time is taken from a real one.
import type { ArtifactMeta } from "../src/types.ts";

export const cardUseNoticeMeta: ArtifactMeta = {
  id: 1,
  sourceId: "card-use-notice",
  dataset: "card-use-notice",
  artifactKey: "fumi-offer-input.json",
  fetchUnitKey: "vpass",
  runStatus: "success",
  runFailureCount: 0,
  statementState: null,
  period: null,
  url: null,
  mime: "application/json",
  fetchedAt: "2023-03-04T05:08:00.000Z",
  sha256: "a".repeat(64),
};

export const vpassText = (fields: Partial<Record<string, string>> = {}) =>
  [
    "合成 太郎 様",
    "",
    `ご利用カード：${fields["card"] ?? "合成カード（ＴＥＳＴ）"}`,
    "",
    `◇利用日：${fields["time"] ?? "2023/03/04 14:05"}`,
    `◇利用先：${fields["merchant"] ?? "TEST SHOP"}`,
    `◇利用取引：${fields["kind"] ?? "買物"}`,
    `◇利用金額：${fields["amount"] ?? "1,234円"}`,
    "",
    "本メールは合成です。",
  ].join("\r\n");

export const myJcbText = (fields: Partial<Record<string, string>> = {}) =>
  [
    `カード名称　：　${fields["card"] ?? "合成ＪＣＢカード"}`,
    "",
    `【ご利用日時(日本時間)】　${fields["time"] ?? "2023/03/04 08:05"}`,
    `【ご利用金額】　${fields["amount"] ?? "5,678円"}`,
    `【ご利用先】　${fields["merchant"] ?? "ゴウセイシヨウテン"}`,
    "",
    "▼【ご利用先】について",
  ].join("\n");

export const vpassInput = (text = vpassText()) => ({
  from: "statement@vpass.ne.jp",
  subject: "ご利用のお知らせ【三井住友カード】",
  text,
  envelope: { from: "bounce@example.invalid", to: "Cards@example.invalid" },
  authenticatedDomain: "vpass.ne.jp",
});
export const myJcbInput = (text = myJcbText()) => ({
  from: "mail@qa.jcb.co.jp",
  subject: "JCBカード／ショッピングご利用のお知らせ",
  text,
  envelope: { from: "bounce@example.invalid", to: "cards@example.invalid" },
  authenticatedDomain: "qa.jcb.co.jp",
});

export const offeredNotice = (input: Record<string, unknown> = vpassInput()) => ({
  schemaVersion: "card-use-notice-input-v1",
  manifestVersion: "1.0.0",
  source: {
    eventId: "e".repeat(64),
    rawSha256: "b".repeat(64),
    receivedAt: "2023-03-04T05:08:00.000Z",
  },
  input,
});
