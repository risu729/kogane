import { describe, expect, test } from "bun:test";
import { coverageClaimViolations } from "../../domain/src/coverage.ts";
import { cardUseNotice } from "../src/parsers/card-use-notice.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import type { ArtifactMeta } from "../src/types.ts";
import {
  cardUseNoticeMeta,
  myJcbInput,
  myJcbText,
  offeredNotice,
  vpassInput,
  vpassText,
} from "./card-use-notice-fixture.ts";

const parse = (value: unknown, meta: Partial<ArtifactMeta> = {}) =>
  cardUseNotice.parse(new TextEncoder().encode(JSON.stringify(value)), {
    ...cardUseNoticeMeta,
    ...meta,
  });
const vpass = (fields: Partial<Record<string, string>>) =>
  parse(offeredNotice(vpassInput(vpassText(fields)))).observations[0] as unknown as Record<
    string,
    unknown
  >;
const refusal = (text: string) => () => parse(offeredNotice(vpassInput(text)));

describe("card-use-notice", () => {
  test("an SMBC Card mail is one row of its own kind, not a transaction", () => {
    expect(PARSERS.filter((parser) => parser.accepts(cardUseNoticeMeta))).toEqual([cardUseNotice]);
    const { observations, issues, coverage } = parse(offeredNotice());
    expect(observations as unknown[]).toEqual([
      {
        kind: "card_use_notice",
        mailRef: "b".repeat(64),
        issuerSourceId: "vpass",
        deliveredTo: "cards@example.invalid",
        noticeKind: "purchase",
        cardName: "合成カード（ＴＥＳＴ）",
        usageDate: "2023-03-04",
        usedAt: "2023-03-04T05:05:00.000Z",
        amountText: "1234",
        amountScale: 0,
        currency: "JPY",
        merchant: "TEST SHOP",
        observedAt: "2023-03-04T05:08:00.000Z",
        rawLocator: "json:$.input.text",
      },
    ]);
    expect(issues).toEqual([]);
    expect(coverageClaimViolations(coverage![0]!)).toEqual([]);
  });

  test("a JCB mail prints a morning minute whose UTC day is the day before", () => {
    expect(parse(offeredNotice(myJcbInput())).observations[0] as unknown).toMatchObject({
      issuerSourceId: "myjcb",
      noticeKind: "purchase",
      cardName: "合成ＪＣＢカード",
      usageDate: "2023-03-04",
      usedAt: "2023-03-03T23:05:00.000Z",
      amountText: "5678",
      merchant: "ゴウセイシヨウテン",
    });
  });

  test("amounts keep their sign, decimals and currency", () => {
    expect(vpass({ amount: "1,234.00JPY" })).toMatchObject({
      amountText: "1234.00",
      amountScale: 2,
      currency: "JPY",
    });
    expect(vpass({ amount: "12.34USD" })).toMatchObject({
      amountText: "12.34",
      amountScale: 2,
      currency: "USD",
    });
    // A cancellation has been seen with either sign.
    expect(vpass({ kind: "取消", amount: "-123円" })).toMatchObject({
      noticeKind: "cancellation",
      amountText: "-123",
    });
    expect(vpass({ kind: "取消", amount: "123円" })).toMatchObject({ amountText: "123" });
    expect(vpass({ kind: "返品", amount: "-123円" })).toMatchObject({ noticeKind: "return" });
  });

  test("an empty shop is a missing value", () => {
    expect(vpass({ merchant: "" })).toMatchObject({ merchant: null });
  });

  test("any other text is refused with a closed code", () => {
    for (const [text, code] of [
      ["", "layout_unsupported"],
      [`${vpassText()}\n◇利用金額：1円`, "layout_unsupported"],
      [vpassText({ kind: "キャッシング" }), "kind_unsupported"],
      [vpassText({ kind: "constructor" }), "kind_unsupported"],
      [vpassText({ card: "" }), "field_unsupported"],
      [vpassText({ time: "2023/02/30 10:00" }), "time_unparsed"],
      [vpassText({ time: "0023/03/04 14:05" }), "time_unparsed"],
      [vpassText({ time: "2023/03/04" }), "time_unparsed"],
      [vpassText({ amount: "1,23円" }), "amount_unparsed"],
      [vpassText({ amount: "約1,234円" }), "amount_unparsed"],
      [vpassText({ amount: "-123円" }), "amount_unsupported"],
    ] as const)
      expect(refusal(text), code).toThrow(`card_use_notice_${code}`);
    expect(() => parse(offeredNotice(myJcbInput(myJcbText({ card: "" }))))).toThrow(
      "card_use_notice_field_unsupported",
    );
    expect(() => parse(offeredNotice(myJcbInput("本文なし")))).toThrow(
      "card_use_notice_layout_unsupported",
    );
  });

  test("only an authenticated known notice in a clean run is read", () => {
    const input = vpassInput();
    for (const [changed, code] of [
      [{ ...input, subject: "ご利用明細のお知らせ" }, "template_unsupported"],
      [{ ...input, from: "statement@example.invalid" }, "template_unsupported"],
      [{ ...input, authenticatedDomain: null }, "domain_unverified"],
      [{ ...input, authenticatedDomain: "example.invalid" }, "domain_unverified"],
      [{ ...input, envelope: undefined }, "input_unsupported"],
      [{ ...input, text: undefined }, "input_unsupported"],
    ] as const)
      expect(() => parse(offeredNotice(changed)), code).toThrow(`card_use_notice_${code}`);
    expect(() => parse({ ...offeredNotice(), schemaVersion: "v2" })).toThrow("input_unsupported");
    expect(() => parse(offeredNotice(), { runStatus: "partial" })).toThrow("unit_ineligible");
  });
});
