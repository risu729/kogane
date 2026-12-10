// Entirely synthetic. Only the provider's form names, hidden-field names,
// table classes and `data-sortindex` keys observed on PRESTIA Mobile
// (docs/sources/prestia.md, 2026-12-10) are mirrored; no customer value,
// identifier, label or date is reproduced.
import { prestiaBankHtml } from "./prestia-bank-fixture.ts";

export const YEN_SORT_KEYS = ["date", "transactionContents", "withdrawalSortKey", "depositSortKey"];
export const FOREIGN_SORT_KEYS = [...YEN_SORT_KEYS, "transactionStandardRateSortKey"];

/** Detail keys of `prestiaBankHtml()` rows in document order. */
export const FIXTURE_DETAIL_KEYS = [
  "yenSaving-0",
  "yenSaving-1",
  "foreignCurrencySaving-0",
  "foreignCurrencySaving-1",
  "foreignCurrencySaving-2",
  "foreignCurrencyTimeDeposit-0",
];
const DETAIL_CELL = /<td>(?:<a [^>]*>)?詳細へ(?:<\/a>)?<\/td>/gu;

/** The balance fixture with the observed `doTransaction` detail link in each row's last cell. */
export function prestiaBalanceWithLinks(keys: readonly string[] = FIXTURE_DETAIL_KEYS): string {
  let index = 0;
  return prestiaBankHtml().replace(DETAIL_CELL, () => {
    const key = keys[index++];
    return key === undefined
      ? "<td>詳細へ</td>"
      : `<td><a href="javascript:doTransaction('/accountinfo/ACKZDSPkozashosai','${key}',false,null,ACKZDSP,null,null);">詳細へ</a></td>`;
  });
}

export function prestiaHiddenForm(
  name: string,
  token: string,
  extra: Record<string, string> = {},
): string {
  return Object.entries({
    _FRAMEID: "frame",
    _TARGETID: "",
    _LUID: "private-luid",
    _TOKEN: token,
    _FORMID: name,
    _SUBINDEX: "",
    LOCALE: "ja_JP",
    ...extra,
  })
    .map(([key, value]) => `<input type="hidden" name="${key}" value="${value}">`)
    .join("");
}

export interface ActivityPageInput {
  label: string;
  from: string;
  to: string;
  currency: string;
  rows?: string[][];
  totalRow?: number;
  totalPage?: number | "";
  pageIndex?: number | "";
  /** `#errorMsgArea` text, e.g. `…(ACKSDSP13)`. */
  message?: string;
  token?: string;
  /** Leave out both result renderings (an empty period may). */
  noTables?: boolean;
  /** Card rows that differ from the table rows. */
  cardRows?: string[][];
}

/** A raw `ACKZDSPkozashosai` / `ACKSDSPnext2` / `ACKSDSPpages` response. */
export function prestiaActivityPage(input: ActivityPageInput): string {
  const rows = input.rows ?? [];
  const keys = input.currency === "JPY" ? YEN_SORT_KEYS : FOREIGN_SORT_KEYS;
  const totalRow = input.totalRow ?? rows.length;
  const totalPage = input.totalPage ?? Math.max(1, Math.ceil(totalRow / 20));
  const table = `<table class="table table-normal mc_table-normal__1 mc_cardTbl_origin"><thead><tr>${keys
    .map((key) => `<th data-sortindex="${key}">見出し</th>`)
    .join("")}</tr></thead><tbody>${rows
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
  const cards = `<div class="mc_cardTbl mc_cardTbl_history mc_hide">${(input.cardRows ?? rows)
    .map(
      (row) =>
        `<div class="mc_cardTbl_row">${row
          .map(
            (cell, index) =>
              `<div class="mc_cardTbl_thtd no__${index + 1}${cell ? "" : " empty"}"><div class="mc_cardTbl_th" data-sortindex="${keys[index]}">見出し</div><div class="mc_cardTbl_td">${cell}</div></div>`,
          )
          .join("")}</div>`,
    )
    .join("")}</div>`;
  return `<html><head><script>secretCookie='synthetic-secret'</script></head><body><form name="PRESTIAHEADERFORM">${prestiaHiddenForm("PRESTIAHEADERFORM", "header-token")}</form><div id="errorMsgArea">${input.message ?? ""}</div><form name="ACKSDSP" action="/ib/accountinfo/ACKSDSPnext2.prst">${prestiaHiddenForm(
    "ACKSDSP",
    input.token ?? "activity-token",
    {
      JUMP_PAGE: "",
      TOTAL_PAGE: String(totalPage),
      TOTAL_ROW: String(totalRow),
      PAGE_INDEX: String(input.pageIndex ?? 1),
      SORT_INDEX: "",
      SORT_ORDER: "",
      EVENTID_PREFIX: "/accountinfo/ACKSDSP",
      selectAccountIndex: "0",
    },
  )}<table class="table table-form mc_table-form__1"><tbody><tr><th>口座</th><td><span>${input.label}</span></td></tr></tbody></table><input type="radio" name="inquiryPeriodDesignate" value="3" checked><input type="text" name="tradingHistoryPeriodFrom" value="${input.from}" maxlength="10"><input type="text" name="tradingHistoryPeriodTo" value="${input.to}" maxlength="10"><div class="account mc_account__1">${input.noTables ? "" : table + cards}</div></form></body></html>`;
}

/** `count` synthetic rows dated from `newest` backwards, one per day, newest first. */
export function activityRows(currency: string, count: number, newest: string): string[][] {
  const start = Date.parse(`${newest.replaceAll("/", "-")}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(start - index * 86_400_000)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "/");
    const outflow = index % 2 === 0;
    const amount = currency === "JPY" ? `${1000 + index} JPY` : `${index + 1}.25 ${currency}`;
    const row = [
      date,
      `合成取引 ${index % 3} / SYNTHETIC`,
      outflow ? amount : "",
      outflow ? "" : amount,
    ];
    return currency === "JPY" ? row : [...row, index % 2 ? "-" : `1 ${currency} につき 123.45 JPY`];
  });
}
