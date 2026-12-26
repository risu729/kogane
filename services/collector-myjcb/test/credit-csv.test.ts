import { expect, test } from "bun:test";
import { validateCreditCsvText } from "../src/collector";

test("finds the 12-column CSV header after metadata lines", () => {
  const header = [
    "ご利用者",
    "カテゴリ",
    "ご利用日",
    "ご利用先など",
    "ご利用金額(￥)",
    "支払区分",
    "今回回数",
    "訂正サイン",
    "お支払い金額(￥)",
    "国内／海外",
    "摘要",
    "備考",
  ].join(",");
  expect(() => validateCreditCsvText(`お支払い日,2026年1月1日\r\n${header}\r\n`)).not.toThrow();
});
