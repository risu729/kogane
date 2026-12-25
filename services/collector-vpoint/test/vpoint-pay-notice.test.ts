import { describe, expect, test } from "bun:test";
import { readNotice } from "../src/vpoint-pay-notice";

describe("V Point Pay notice text", () => {
  test("reads an explicit point-funded usage without changing signs", () => {
    expect(
      readNotice(
        "usage",
        [
          "◇利用先：テスト加盟店",
          "◇取引内容：ショッピング",
          "◇利用金額：1,234円",
          "（内、利用Vポイント数： 200ポイント）",
          "＜ご利用後の残高＞",
          "1,000円",
        ].join("\r\n"),
      ),
    ).toEqual({
      merchant: "テスト加盟店",
      detail: "ショッピング",
      amountYen: 1234,
      usedPoints: 200,
      balanceYen: 1000,
    });
  });

  test("reads the detail a balance addition states under its own label", () => {
    expect(readNotice("balance-addition", "◇加算方法：合成\n◇加算額：700円")).toEqual({
      merchant: null,
      detail: "合成",
      amountYen: 700,
      usedPoints: null,
      balanceYen: null,
    });
  });

  test("reads one exact post-usage balance, including an explicit zero", () => {
    for (const [text, expected] of [
      ["◇利用後の残高：12,345円", 12345],
      ["＜ご利用後の残高＞\r\n　0 円　", 0],
      ["＜ご利用後の残高＞\r\n", null],
      ["＜ご利用後の残高＞\r\n\r\n10円\r\n\r\nなお、ご了承ください。", 10],
      ["＜ご利用後の残高＞\r\n\r\nなお、ご了承ください。\r\n10円", null],
      ["＜チャージ後の残高＞\r\n\r\n10円", null],
      ["＜ご利用後の残高＞\r\n◇利用金額：10円", null],
      ["＜ご利用後の残高＞\r\n10ポイント", null],
      ["＜ご利用後の残高＞\r\n10円と20円", null],
      ["＜ご利用後の残高＞\r\n10円\r\n◇利用後の残高：10円", null],
      ["＜ご利用後の残高＞\r\n10円\r\n＜ご利用後の残高＞\r\n20円", null],
      ["◇利用後の残高：\r\n◇チャージ金額：10円", null],
      ["◇利用先：利用後の残高：10円", null],
    ] as const)
      expect(readNotice("usage", text).balanceYen, text).toBe(expected);
  });

  test("does not borrow a usage balance for any other type of notice", () => {
    for (const [type, amountLabel, balanceLabel] of [
      ["charge", "チャージ金額", "チャージ後の残高"],
      ["balance-addition", "加算額", "加算後のプリペイド残高"],
    ] as const) {
      const text = `◇${amountLabel}：15円\r\n＜ご利用後の残高＞\r\n250円`;
      expect(readNotice(type, text)).toMatchObject({ amountYen: 15, balanceYen: null });
      expect(readNotice(type, `${text}\r\n◇${balanceLabel}：50円`).balanceYen).toBe(50);
    }
  });

  test("reads the balance a charge notice puts under its own heading", () => {
    const text =
      "◇取引内容　:　入金\r\n◇チャージ金額　:　1,000円\r\n\r\n＜チャージ後の残高＞\r\n\r\n1,500円";
    expect(readNotice("charge", text)).toMatchObject({ amountYen: 1000, balanceYen: 1500 });
    const duplicate = `${text}\r\n◇チャージ後の残高：1,500円`;
    expect(readNotice("charge", duplicate).balanceYen).toBeNull();
  });

  test("never guesses a number from another line or part of a malformed field", () => {
    for (const text of [
      "◇利用金額：\r\n◇利用後の残高：12円",
      "◇利用金額：前回分1円",
      "◇利用金額：1.5円",
      "◇利用金額：,円",
      "◇利用金額：1,01円",
      "◇利用金額：1,200円 12円",
      "◇利用金額：9007199254740992円",
      "◇利用金額：100円\r\n◇利用金額：100円",
      "◇利用先：利用金額：10円",
      "◇累計利用金額：1円",
    ])
      expect(readNotice("usage", text).amountYen, text).toBeNull();
    for (const text of [
      "（内、利用Vポイント数：1,1ポイント）",
      "内、利用Vポイント数：\r\n別の残高：5ポイント",
      "内、利用Ｖポイント数：1ポイント\r\n内、利用Vポイント数：2ポイント",
    ])
      expect(readNotice("usage", text).usedPoints, text).toBeNull();
    expect(readNotice("usage", "◇利用金額：-1,200円").amountYen).toBe(-1200);
  });
});
