// What a structure line may say. Every value is invented.
import { describe, expect, test } from "bun:test";
import { describeOutline, type Outline } from "../src/structure";

const LOGIN = ["syntheticuser", "syntheticpass", "7391"];
const empty: Outline = {
  title: "",
  headings: [],
  lines: [],
  listed: [],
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
  "カードについて:現在メンテナンス中のため、しばらくお待ちください",
  "12月27日2:00から6:00までご利用いただけません".replace(/[0-9]+/gu, "#"),
  "NOT FOUND",
  "SESSION EXPIRED",
  "ご本人様確認のお願い",
  "MY DIGITAL CONNECT",
  "アクセスがたくさん発生し、様々なサービスが多様な様子です",
  "ご利用区分",
  "ご利用のブラウザでは表示できません（JavaScriptを有効にしてください）",
])("the page's own words stay: %s", (line) => {
  expect(said(line)).toEqual([line]);
});

test.each([
  ["山田 太郎 様", "<secret> 様"],
  ["ようこそ、山田　太郎さん", "ようこそ、<secret>さん"],
  ["お客様番号のご案内 山田さま", "お客様<secret>さま"],
  ["担当は山田様", "<name>様"],
  ["架空 会員様", "<name>様"],
  ["岸 様", "<name>様"],
  ["TARO YAMADA", "<name>"],
  ["ＴＡＲＯ　ＹＡＭＡＤＡ", "<name>"],
  ["ﾔﾏﾀﾞ ﾀﾛｳ", "<name>"],
  ["氏名：架空 花子", "氏名：<text>"],
  ["ご利用店名: 架空書店", "ご利用店名: <text>"],
  ["〒100-0001 東京都架空区架空1-2-3 架空荘101", "〒# <address>"],
  ["大阪府架空市架空町１", "<address>"],
  ["神奈川県　架空市架空町1-2-3 架空荘", "<address>"],
  ["架空市架空区架空1-2-3 架空荘", "<address>"],
  ["架空 花子 会員様", "<secret> <name>様"],
  ["氏名 架空花子", "氏名 <text>"],
  ["カード名称 架空ゴールド", "カード名称 <text>"],
  ["種別：本会員 氏名：架空花子", "種別：本会員 氏名：<text>"],
  ["ご利用日：1/4 ご利用店名：架空書店", "ご利用日：#/# ご利用店名：<text>"],
  ["氏名：架空花子、架空太郎", "氏名：<text>"],
  ["フリガナ：カクウ ハナコ", "フリガナ：<text>"],
  ["Name: Taro Yamada", "Name: <text>"],
  ["お名前：架空花子：本会員", "お名前：<text>"],
  ["お名前：架空花子。ご登録内容をご確認ください。", "お名前：<text>ご登録内容をご確認ください。"],
  [
    "会員情報：ご登録内容をご確認ください。お名前：架空花子",
    "会員情報：ご登録内容をご確認ください。お名前：<text>",
  ],
  [
    "ご利用店名：架空書店 ご利用金額：1,200円 ※確定前の情報です",
    "ご利用店名：<text> ※確定前の情報です",
  ],
  ["【必須】お名前 架空花子", "【必須】お名前 <text>"],
  ["お名前※ 架空花子", "お名前※ <text>"],
  ["お勤め先 架空商事", "お勤め先 <text>"],
  ["カード名称：架空ゴールド（番号：1234）", "カード名称：<text>"],
  ["カード名称 架空ゴールド：本会員", "カード名称 <text>"],
  ["【エラー】氏名：架空花子", "【エラー】氏名：<text>"],
  ["【氏名】架空花子", "【氏名】<text>"],
  ["氏名(カナ) カクウ", "氏名(カナ) <text>"],
  ["勤務先名：架空商事", "勤務先名：<text>"],
  ["ご利用カード：架空", "ご利用カード：<text>"],
  ["ご本人：架空花子", "ご本人：<text>"],
  ["パスワード：Syn-pw", "パスワード：<text>"],
  ["ログインID hanako_k", "ログインID <text>"],
  ["KAKUU HANAKO CARD", "<name>"],
  ["認証コードエラー：481516", "認証コードエラー：<text>"],
  ["カード番号 エラー：4242", "カード番号 <text>"],
  ["エラーコード：4242/4242/4242", "エラーコード：#/#/#"],
  ["エラーコード：4242・4242", "エラーコード：#・#"],
  ["カード番号エラー：4242-4242-4242-4242", "カード番号エラー：<text>"],
  ["入力エラー 090-1234-5678", "入力エラー #"],
  ["エラー：2096年1月4日", "エラー：#年#月#日"],
  ["お支払いエラー：5,000円", "お支払いエラー：#円"],
  ["携帯電話 090-1234-5678 に送信しました", "携帯電話 <text> に送信しました"],
  ["カード 4242 4242 4242 4242", "カード #"],
  ["taro@example.invalid", "<email>"],
  ["ログイン中 syntheticuser", "ログイン中 <secret>"],
  ["2096年1月4日 1,234円 ＋５，０００円", "#年#月#日 #円 ＋＃円"],
  ["認証コード：123456", "認証コード：<text>"],
  ["エラーコード：7391", "エラーコード：<secret>"],
  ["トークン a1b2c3d4e5f6a7b8c9d0", "トークン <token>"],
])("personal data and numbers go: %s", (line, left) => {
  expect(said(line)).toEqual([left]);
});

const cell = (text: string, more: object = {}) => ({
  head: false,
  values: [[null as string | null, text] as const],
  parts: false,
  colSpan: 1,
  rowSpan: 1,
  controls: [],
  ...more,
});
const head = (text: string, more: object = {}) => cell(text, { head: true, ...more });
const table = (...rows: ReturnType<typeof cell>[][]) => ({
  head: 0,
  bodies: 1,
  more: 0,
  rows: rows.map((cells) => ({ shown: true, cells })),
});
const described = (found: Partial<Outline>) => describeOutline({ ...empty, ...found }, LOGIN);
const rows = (...given: ReturnType<typeof cell>[][]) =>
  (described({ tables: [table(...given)] })["tables"] as { rows: unknown[][] }[])[0]!.rows.map(
    ([, , ...cells]) => cells,
  );

test("a value the page names as personal goes everywhere else too", () => {
  expect(
    described({
      title: "架空書店のご利用",
      headings: [[2, "", "架空花子のご登録内容"]],
      lines: ["ようこそ架空花子様", "架空 太郎", "様", "架空太郎の明細", "会員名", "架空次郎"],
      listed: [["カード名称", "架空ゴールド (本会員)"]],
      links: [
        ["架空書店", "https://www2.cr.mufg.jp/newsplus/a.html"],
        ["架空ゴールド", "https://www2.cr.mufg.jp/newsplus/b.html"],
      ],
      controls: [[0, "a", "submit", "shown", "架空次郎"]],
      tables: [
        table(
          [head("ご利用店名"), head("支払方法")],
          [cell("架空書店"), cell("口座振替")],
          [cell("岸"), cell("口座振替")],
        ),
      ],
    }),
  ).toMatchObject({
    title: "<secret>のご利用",
    headings: [[2, "", "<secret>のご登録内容"]],
    text: ["ようこそ<secret>様", "<text>", "様", "<secret>の明細", "会員名"],
    links: [
      ["<text>", "www2.cr.mufg.jp/newsplus/a.html"],
      ["<secret>", "www2.cr.mufg.jp/newsplus/b.html"],
    ],
    controls: [[0, "a", "submit", "shown", "<text>"]],
    tables: [
      {
        rows: [
          [1, "shown", "th:ご利用店名", "th:支払方法"],
          [2, "shown", "td:<text>", "td:口座振替"],
        ],
      },
    ],
  });
});

test("a table cell is read by what names it", () => {
  // The heads can be ordinary cells, and a pair names its second cell.
  expect(
    rows([cell("ご利用店名"), cell("ご利用金額")], [cell("架空書店"), cell("1,200円")]),
  ).toEqual([
    ["td:ご利用店名", "td:ご利用金額"],
    ["td:<text>", "td:#円"],
  ]);
  expect(rows([cell("ご請求額"), cell("1,200円")], [cell("架空カード"), cell("選択中")])).toEqual([
    ["td:ご請求額", "td:#円"],
    ["td:<text>", "td:<text>"],
  ]);
  // Wider than its head, and under a head that covers all of it.
  expect(
    rows(
      [head("No"), head("ご利用店名"), head("金額"), head("摘要", { colSpan: 2 })],
      [head("", { colSpan: 3 }), head("都市名"), head("換算レート")],
      [head("1"), cell("架空書店", { colSpan: 2 }), cell("年会費", { colSpan: 2 })],
    )[2],
  ).toEqual(["th:#", ["td:<text>", 2, 1], ["td:年会費", 2, 1]]);
  // A cell over several rows moves the ones beside it.
  expect(
    rows(
      [head("区分"), head("ご利用店名"), head("回数")],
      [cell("国内", { rowSpan: 0 }), cell("架空書店"), cell("リボ")],
      [cell("架空食堂"), cell("リボ")],
    ),
  ).toEqual([
    ["th:区分", "th:ご利用店名", "th:回数"],
    [["td:国内", 1, 0], "td:<text>", "td:リボ"],
    ["td:<text>", "td:リボ"],
  ]);
  // A notice stays without a label, and a form in a personal cell goes.
  expect(rows([cell("不正なアクセスです。")], [cell("架空"), cell("あ"), cell("い")])).toEqual([
    ["td:不正なアクセスです。"],
    ["td:<text>", "td:<text>", "td:<text>"],
  ]);
  expect(
    described({
      lines: ["架空ゴールド 変更"],
      tables: [
        table([head("カード名称"), cell("架空ゴールド 変更", { parts: true })]),
        table([cell("架空の頁", { parts: true })]),
      ],
    }),
  ).toMatchObject({
    text: ["<text>"],
    tables: [
      { rows: [[1, "shown", "th:カード名称", "td:<text>"]] },
      { rows: [[1, "shown", "td:"]] },
    ],
  });
});

describe("a table of card use", () => {
  // The unconfirmed month was never looked at: its heads can have other words.
  const line = [cell("2096/01/04"), cell("架空書店"), cell("リボ"), cell("1,200"), cell("１月分")];
  const heads = (shop: string, day = "ご利用日") =>
    [day, shop, "支払回数", "ご利用金額（円）", "摘要"].map((text) => head(text));

  test.each([
    ...["ご利用内容", "ご利用場所", "ご利用明細", "商品", "お取引内容", "商品区分"],
    ...["ご利用内容 ご利用日", "ご利用内容 摘要", "ご利用内容・備考", "ご利用内容（日本円）"],
  ])("hides the cells under %s", (shop) => {
    const kept = ["td:#/#/#", "td:<text>", "td:リボ", "td:#", "td:＃月分"];
    expect(rows(heads(shop), line)[1]).toEqual(kept);
    expect(rows(heads(shop, "お取引日"), line)[1]).toEqual(kept);
    const overseas = ["現地通貨額", "通貨名称", "換算レート"].map((text) => head(text));
    const wide = [...line.slice(0, 4), cell("１月分", { colSpan: 3 })];
    expect(
      rows(
        [...heads(shop).slice(0, 4), head("摘要", { colSpan: 3 })],
        [head("", { colSpan: 4 }), ...overseas],
        wide,
      )[2],
    ).toEqual([...kept.slice(0, 4), ["td:＃月分", 3, 1]]);
  });

  test("hides what stands alone in its row", () => {
    const blank = ["", "", "", ""].map((text) => cell(text));
    for (const holder of [
      [head("架空　花子", { colSpan: 5 })],
      [head("架空　花子")],
      [cell("架空　花子")],
      [head("架空　花子"), ...blank],
      [cell("架空　花子"), ...blank],
      [head("架空　花子", { colSpan: 4 }), head("")],
    ])
      expect(JSON.stringify(rows(heads("ご利用店名"), holder, line))).not.toContain("架空");
  });

  test("reads a label in the cell and a table of pairs in the same way", () => {
    const labelled = (term: string, text: string) => ({
      ...cell(""),
      values: [[term, text] as const],
    });
    expect(
      rows(heads("ご利用店名"), [labelled("ご利用内容", "架空書店"), ...line.slice(1)])[1]![0],
    ).toBe("td:<text>");
    expect(
      rows([cell("ご利用日"), cell("2096/01/04")], [cell("ご利用内容"), cell("架空書店")]),
    ).toEqual([
      ["td:ご利用日", "td:#/#/#"],
      ["td:ご利用内容", "td:<text>"],
    ]);
  });

  test("keeps the sum and the words of a payment", () => {
    expect(
      rows(
        heads("お支払の種類"),
        [head("合計", { colSpan: 3 }), cell("1,200"), cell("")],
        [cell("2096/01/04"), cell("通常払い"), cell("１"), cell("1,200"), cell("通常払い１月分")],
      ).slice(1),
    ).toEqual([
      [["th:<text>", 3, 1], "td:#", "td:"],
      ["td:#/#/#", "td:通常払い", "td:＃", "td:#", "td:通常払い＃月分"],
    ]);
  });
});

test("a title and a head cell that is a value name nothing", () => {
  expect(
    rows(
      [head("ご登録内容", { colSpan: 2 })],
      [cell("お名前"), cell("架空花子")],
      [cell("フリガナ"), cell("カクウ")],
      [cell("架空"), cell("架空")],
    ),
  ).toEqual([
    [["th:ご登録内容", 2, 1]],
    ["td:お名前", "td:<text>"],
    ["td:フリガナ", "td:<text>"],
    ["td:<text>", "td:<text>"],
  ]);
  const found = described({
    lines: ["架空ゴールドのご案内", "模様替え本舗のご案内"],
    links: [["", ""]],
    tables: [
      table(
        [head("カード名称"), head("ご利用店名")],
        [head("架空ゴールド"), cell("模様替え本舗")],
        [head("合計"), cell("")],
      ),
    ],
  });
  expect(found).toMatchObject({
    title: "",
    text: ["<secret>のご案内"],
    links: [["", ""]],
    tables: [
      {
        rows: [
          [1, "shown", "th:カード名称", "th:ご利用店名"],
          [1, "shown", "th:<text>", "td:<text>"],
          [1, "shown", "th:<text>", "td:"],
        ],
      },
    ],
  });
});

test("a value that ends like a label or has a note is one", () => {
  expect(
    rows(
      [cell("お支払口座"), cell("架空銀行 架空支店")],
      [cell("ご利用店名"), cell("架空百貨店 架空支店")],
      [cell("勤務先"), cell("架空株式会社")],
      [cell("お名前"), cell("架空花子 ※変更する場合はお届けください。")],
      [cell("お名前"), cell("未登録です。")],
    ),
  ).toEqual([
    ["td:お支払口座", "td:<text>"],
    ["td:ご利用店名", "td:<text>"],
    ["td:勤務先", "td:<text>"],
    ["td:お名前", "td:<text> ※変更する場合はお届けください。"],
    ["td:お名前", "td:未登録です。"],
  ]);
  expect(said("お支払口座", "架空銀行 架空支店")).toEqual(["お支払口座", "<text>"]);
  expect(said("お取引支店", "架空本町")).toEqual(["お取引支店", "<text>"]);
  expect(said("金融機関名", "架空銀行")).toEqual(["金融機関名", "<text>"]);
  expect(said("セイ", "カクウ")).toEqual(["セイ", "<text>"]);
  expect(said("秘密の質問の答え：架空")).toEqual(["秘密の質問の答え：<text>"]);
  expect(said("お名前", "ヤマダ カナ")).toEqual(["お名前", "<text>"]);
  expect(said("パスワード", "エラーコード", "E0012")).toEqual([
    "パスワード",
    "エラーコード",
    "E0012",
  ]);
});

test("a line is read by the label above it", () => {
  expect(said("お名前 必須", "架空花子", "お名前*", "架空太郎")).toEqual([
    "お名前 <text>",
    "<text>",
    "お名前*",
  ]);
  expect(
    said("ご住所", "〒100-0001", "架空荘", "以上です。", "架空の案内", "エラーコード", "E0012"),
  ).toEqual(["ご住所", "<text>", "以上です。", "架空の案内", "エラーコード", "E0012"]);
  expect(said("ご本人確認のお願い", "通信を遮断しました")).toEqual([
    "ご本人確認のお願い",
    "通信を遮断しました",
  ]);
  expect(said("カード番号", "通信を遮断しました")).toEqual(["カード番号", "通信を遮断しました"]);
});

test("a large page takes no long time", () => {
  const started = performance.now();
  for (const part of ["山", "A", "ﾔ ", "1 ", "東京都", "名：", "県市", " A", "名 ", "様", "エラー"])
    said(part.repeat(20_000));
  const lines = Array.from({ length: 300 }, (_, index) => `${"架空の文章".repeat(50)}${index}`);
  const usage = Array.from({ length: 500 }, (_, index) => [
    cell(`架空書店${"店".repeat(index % 40)}${index}番`),
    cell("1,200円"),
  ]);
  described({ lines, tables: [table([head("ご利用店名"), head("金額")], ...usage)] });
  expect(performance.now() - started).toBeLessThan(5_000);
});
