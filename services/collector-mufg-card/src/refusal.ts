import {
  readMufgCardDetail,
  readMufgCardOverview,
  MUFG_CARD_MONTH_HEADINGS,
  type MufgCardMonthState,
} from "../../../packages/domain/src/mufg-card";

const CARD = "card-" + "a".repeat(16);
const LATE = ["お支払日", "9999年12月31日"];
const LINE = ["2000/01/01", "x", "１", "", "1", "１月分", "", "", "", ""];
const COLUMNS = [
  "day",
  "place",
  "count",
  "installment",
  "amount",
  "note",
  "overseas-place",
  "overseas-amount",
  "currency",
  "rate",
];
const MONTH = {
  card: CARD,
  payment: LATE,
  section: "ご利用明細",
  headers: [
    ["ご利用日", "ご利用店名", "支払回数", "何回目", "ご利用金額（円）", "摘要"],
    ["海外ご利用店名/海外都市名", "現地通貨額", "通貨名称", "換算レート"],
  ],
  rows: [LINE],
};
/** The table without the two columns of the payment count. */
const uncounted = <T>(cells: readonly T[]) => cells.filter((_, at) => at !== 2 && at !== 3);
const UNCOUNTED_MONTH = {
  ...MONTH,
  headers: [uncounted(MONTH.headers[0]!), MONTH.headers[1]],
  rows: [uncounted(LINE)],
};
const OVERVIEW = {
  card: CARD,
  heading: "請求額・利用明細照会",
  section: "請求額一覧",
  headers: ["", "お支払日", "お支払合計額", "ご利用明細", "お支払方法"],
  bills: [
    ["未確定分", "2000年2月1日", "1円"],
    ["確定分", "2000年1月1日", "1円"],
  ],
  points: ["交換可能ポイント", "1ポイント"],
};

function accepts(read: (value: unknown) => unknown, value: object): boolean {
  try {
    read(value);
    return true;
  } catch {
    return false;
  }
}

/** Which parts of a view its reader refuses, with how often: each part is put
 * alone into a view the reader accepts. It holds no value of the page, and is
 * empty when only the parts together are refused. */
export function refusedParts(
  view: Record<string, unknown>,
  state: MufgCardMonthState = "confirmed",
): Record<string, number> {
  const refused: Record<string, number> = {};
  if (!("rows" in view)) {
    for (const part of ["heading", "section", "headers", "bills", "points"])
      if (!accepts(readMufgCardOverview, { ...OVERVIEW, [part]: view[part] })) refused[part] = 1;
    return refused;
  }
  const read = (value: unknown) => readMufgCardDetail(value, state);
  const first: unknown = Array.isArray(view["headers"]) ? view["headers"][0] : null;
  const counted = !Array.isArray(first) || first.length !== UNCOUNTED_MONTH.headers[0]!.length;
  const [layout, columns] = counted ? [MONTH, COLUMNS] : [UNCOUNTED_MONTH, uncounted(COLUMNS)];
  const month = { ...layout, heading: MUFG_CARD_MONTH_HEADINGS[state] };
  // The headers say which cells a line has, so they are tried with its own.
  for (const part of ["heading", "payment", "section", "headers"])
    if (!accepts(read, { ...month, [part]: view[part] })) refused[part] = 1;
  const rows: unknown[] = Array.isArray(view["rows"]) ? view["rows"] : [];
  if (rows.length === 0 || rows.length > 1000) refused["row-count"] = 1;
  for (const row of rows.slice(0, 1000)) {
    if (!Array.isArray(row) || row.length !== columns.length) {
      refused["columns"] = (refused["columns"] ?? 0) + 1;
      continue;
    }
    for (const [index, column] of columns.entries()) {
      const line = month.rows[0]!.map((cell, at): unknown => (at === index ? row[at] : cell));
      if (!accepts(read, { ...month, rows: [line] })) refused[column] = (refused[column] ?? 0) + 1;
      else if (
        column === "day" &&
        !refused["payment"] &&
        !accepts(read, { ...month, payment: view["payment"], rows: [line] })
      )
        refused["day-after-payment"] = (refused["day-after-payment"] ?? 0) + 1;
    }
  }
  return refused;
}
