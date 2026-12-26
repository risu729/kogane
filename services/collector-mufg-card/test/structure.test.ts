// What a structure line may say. Every value is invented.
import { expect, test } from "bun:test";
import { describeOutline, type Outline } from "../src/structure";

const LOGIN = ["syntheticuser", "syntheticpass", "7391"];
const empty: Outline = {
  title: "",
  headings: [],
  lines: [],
  links: [],
  frames: [],
  forms: [],
  controls: [],
  tables: [],
};
const said = (...lines: string[]) =>
  describeOutline({ ...empty, lines }, LOGIN)["text"] as string[];

test.each([
  "不正なアクセスを検知したため、通信を遮断しました。",
  "お客様のご都合により、お手続きを中断しました。",
  "同様のエラーが続く場合は、しばらくたってから再度お試しください。",
  "エラーコード：E0012",
  "エラー番号 AB-123456",
  "Error code: 503",
  "ご利用のブラウザでは表示できません（JavaScriptを有効にしてください）",
])("the page's own words stay: %s", (line) => {
  expect(said(line)).toEqual([line]);
});

test.each([
  ["山田 太郎 様", "<secret> 様"],
  ["ようこそ、山田　太郎さん", "ようこそ、<name>さん"],
  ["お客様番号のご案内 山田さま", "お客様<secret>さま"],
  ["担当は山田様", "<name>様"],
  ["架空 会員様", "<name>様"],
  ["岸 様", "<name>様"],
  ["TARO YAMADA", "<name>"],
  ["ＴＡＲＯ　ＹＡＭＡＤＡ", "<name>"],
  ["ﾔﾏﾀﾞ ﾀﾛｳ", "<name>"],
  ["氏名：架空 花子", "氏名：<text>"],
  ["ご利用店名: 架空書店", "ご利用店名：<text>"],
  ["〒100-0001 東京都架空区架空1-2-3 架空荘101", "〒# <address>"],
  ["大阪府架空市架空町１", "<address>"],
  ["携帯電話 090-1234-5678 に送信しました", "携帯電話 # に送信しました"],
  ["カード 4242 4242 4242 4242", "カード #"],
  ["taro@example.invalid", "<email>"],
  ["ログイン中 syntheticuser", "ログイン中 <secret>"],
  ["2096年1月4日 1,234円 ＋５，０００円", "#年#月#日 #円 ＋＃円"],
  ["認証コード：123456", "認証コード：#"],
  ["エラーコード：7391", "エラーコード：<secret>"],
  ["トークン a1b2c3d4e5f6a7b8c9d0", "トークン <token>"],
])("personal data and numbers go: %s", (line, left) => {
  expect(said(line)).toEqual([left]);
});

test("a value the page names as personal goes everywhere else too", () => {
  const cell = (label: string | null, text: string) => ({
    head: false,
    values: [[label, text] as const],
    colSpan: 1,
    rowSpan: 1,
    controls: [],
  });
  const found = describeOutline(
    {
      ...empty,
      title: "架空書店のご利用",
      lines: ["架空 花子 様", "架空花子の明細"],
      links: [["架空書店", "https://www2.cr.mufg.jp/newsplus/a.html"]],
      tables: [
        {
          head: 0,
          bodies: 1,
          rows: [
            { shown: true, cells: [cell("ご利用店名", "架空書店"), cell("支払回数", "リボ")] },
            { shown: true, cells: [cell("ご利用店名", "別の店"), cell("支払回数", "リボ")] },
            { shown: true, cells: [cell(null, "見出しなし"), cell("ご利用区分", "")] },
          ],
        },
      ],
    },
    LOGIN,
  );
  expect(found).toMatchObject({
    title: "<secret>のご利用",
    text: ["<secret> 様", "<secret>の明細"],
    links: [["<secret>", "www2.cr.mufg.jp/newsplus/a.html"]],
    tables: [
      {
        rows: [
          [2, "shown", "td:<text>", "td:リボ"],
          [1, "shown", "td:<text>", "td:"],
        ],
      },
    ],
  });
});

test("a long text takes no long time", () => {
  const started = performance.now();
  for (const part of ["山", "A", "ﾔ ", "1 ", "東京都", "名：", "県市", " A"])
    said(part.repeat(50_000));
  expect(performance.now() - started).toBeLessThan(3_000);
});
