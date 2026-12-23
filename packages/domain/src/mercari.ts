// Closed projection of the visible sales-history table. No title, raw
// transaction path, member identifier or transaction-detail content enters
// this boundary. The first cell holds only a source-scoped pseudonym.
import { hasExactKeys, isRecord } from "./guards.ts";
import { parseLocalDate } from "./time.ts";
import { DECIMAL_DIGIT_LIMIT } from "./values.ts";

const HEADERS = [
  "商品タイトル",
  "商品価格",
  "販売手数料(税込)",
  "送料(税込)",
  "他費用(税込)",
  "税率",
  "販売利益",
  "寄付",
  "購入完了日",
];
const FIRST = "https://jp.mercari.com/mypage/listings/sold";

function requireShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("mercari_sales_history_unsupported");
}

function yen(value: unknown) {
  requireShape(
    typeof value === "string" &&
      value.length <= DECIMAL_DIGIT_LIMIT + 1 &&
      /^¥(?:0|[1-9]\d*)$/u.test(value),
  );
  return value.slice(1);
}

function sale(value: unknown, seen: Set<string>, selectedYear: string | null) {
  requireShape(Array.isArray(value) && value.length === HEADERS.length);
  const cells: unknown[] = value;
  const [token, grossCell, feeCell, shippingCell, otherCosts, taxRate, profitCell, donation, day] =
    cells;
  requireShape(
    typeof token === "string" &&
      /^mercari-sale-v1-[0-9a-f]{64}$/u.test(token) &&
      !seen.has(token) &&
      otherCosts === "---" &&
      donation === "---" &&
      typeof taxRate === "string" &&
      /^(?:0|[1-9]\d?|100)%$/u.test(taxRate) &&
      typeof day === "string" &&
      /^\d{4}\/\d{2}\/\d{2}$/u.test(day),
  );
  const purchaseCompletionDay = day.replaceAll("/", "-");
  requireShape(selectedYear === null || purchaseCompletionDay.slice(0, 4) === selectedYear);
  requireShape(
    purchaseCompletionDay >= "2020-01-01" && parseLocalDate(purchaseCompletionDay) !== null,
  );
  const grossYen = yen(grossCell);
  const salesFeeYen = yen(feeCell);
  const shippingYen = yen(shippingCell);
  const profitYen = yen(profitCell);
  // Check only the observed no-additional-cost layout. Preserve both
  // placeholders as printed and use the displayed profit as the amount.
  requireShape(BigInt(grossYen) - BigInt(salesFeeYen) - BigInt(shippingYen) === BigInt(profitYen));
  seen.add(token);
  return {
    token,
    grossYen,
    salesFeeYen,
    shippingYen,
    otherCosts,
    taxRate,
    profitYen,
    donation,
    purchaseCompletionDay,
  };
}

export function readMercariSalesHistory(value: unknown) {
  requireShape(
    isRecord(value) &&
      hasExactKeys(value, ["pages"]) &&
      Array.isArray(value.pages) &&
      value.pages.length >= 1 &&
      value.pages.length <= 3,
  );
  const list: unknown[] = value.pages;
  const first = list[0];
  requireShape(isRecord(first) && typeof first.selected === "string");
  const selected = first.selected;
  requireShape(selected === "全期間" || /^20[2-9]\d年$/u.test(selected));
  const selectedYear = selected === "全期間" ? null : selected.slice(0, 4);
  const route = selectedYear === null ? FIRST : FIRST + "?year=" + selectedYear;
  const delimiter = selectedYear === null ? "?" : "&";
  // The all-period sample reached three full pages. The year sample
  // reached two, or a short first page with neither direction available.
  requireShape(selectedYear === null || list.length <= 2);
  const seen = new Set<string>();
  const pages = Array.from(list, (page: unknown, index) => {
    const pageNumber = index + 1;
    requireShape(
      isRecord(page) &&
        hasExactKeys(page, [
          "route",
          "heading",
          "tab",
          "active",
          "periodLabel",
          "selected",
          "completionNotice",
          "startNotice",
          "previous",
          "next",
          "headers",
          "rows",
        ]) &&
        page.route === (index === 0 ? route : route + delimiter + "page=" + pageNumber) &&
        page.heading === "出品した商品" &&
        page.tab === "販売履歴" &&
        page.active === "page" &&
        page.periodLabel === "表示期間" &&
        page.selected === selected &&
        page.completionNotice === "※ 取引が完了すると販売履歴に追加されます" &&
        page.startNotice === "※ 2020年以降のデータを参照可能です" &&
        page.previous === (index === 0 ? null : "前へ") &&
        Array.isArray(page.headers) &&
        page.headers.length === HEADERS.length &&
        Array.isArray(page.rows),
    );
    requireShape(
      (page.rows.length === 20 && page.next === "次へ") ||
        (selectedYear !== null &&
          list.length === 1 &&
          page.rows.length >= 1 &&
          page.rows.length < 20 &&
          page.next === null),
    );
    const headers = page.headers;
    requireShape(HEADERS.every((label, i) => headers[i] === label));
    return Array.from(page.rows, (row: unknown) => sale(row, seen, selectedYear));
  });
  return { selectedYear, pages };
}
