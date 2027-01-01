import { describe, expect, test } from "bun:test";
import { PrestiaStatementError, readStatementRows, statementPlan } from "../src/statements.ts";

test("a daily plan selects exactly the current and previous issue months across year boundaries", () => {
  const months = Array.from({ length: 36 }, (_, index) =>
    new Date(Date.UTC(2039, index, 1)).toISOString().slice(0, 7),
  );
  for (let current = 12; current < 24; current++) {
    const plan = statementPlan(months[current]!.replace("-", "/") + "/15");
    expect(months.filter(plan.wanted)).toEqual(months.slice(current - 1, current + 1));
  }
});

// Synthetic pages without provider values. The menu's list was observed; that an
// empty year keeps it is inferred from the page sizes (docs/sources/prestia.md).
const EMPTY_YEAR = "合成メッセージ (ACESLST01)";
const RECENT = Array.from({ length: 12 }, (_, i) =>
  i < 3 ? `2040/0${3 - i}` : `2039/${String(15 - i).padStart(2, "0")}`,
);
function page(months: readonly string[], message = ""): string {
  const rows = months
    .map(
      (month, i) =>
        `<tr><td>${month}</td><td><a href="javascript:doTransaction('/accountinfo/ACESLSTnext2','${i}','ACESLST','_blank');">閲覧する</a></td></tr>`,
    )
    .join("");
  return (
    `<div id="errorMsgArea">${message}</div>` +
    `<table class="mc_table-normal__1"><thead><tr><th>発行年月</th><th>取引明細書</th></tr></thead><tbody>${rows}</tbody></table>`
  );
}
function refusal(read: () => unknown): [string, readonly string[]] | undefined {
  try {
    read();
  } catch (error) {
    if (error instanceof PrestiaStatementError) return [error.code, error.messageCodes];
    throw error;
  }
  return undefined;
}

describe("a year search with the code for a year without statements", () => {
  test("is an empty year when the page keeps the menu's list of recent months", () => {
    expect(readStatementRows(page(RECENT))).toHaveLength(12);
    expect(readStatementRows(page(RECENT, EMPTY_YEAR), 2034)).toEqual([]);
    expect(readStatementRows(page([], EMPTY_YEAR), 2034)).toEqual([]);
  });

  test("is refused when the list holds a month of the year or can't be read", () => {
    const listed: [string, number][] = [
      [page(RECENT, EMPTY_YEAR), 2039],
      [page(RECENT, EMPTY_YEAR), 2040],
      [page(["2039/12", "2034/01"], EMPTY_YEAR), 2034],
      // Another link text does not hide the year's row.
      [page(["2034/01"], EMPTY_YEAR).replace("閲覧する", "合成"), 2034],
      // A linked row without a readable month could be the year's.
      [page(["2039/12", "合成"], EMPTY_YEAR), 2034],
      [page(["2039/12"], EMPTY_YEAR) + page(["2039/11"]), 2034],
      [page(["2039/12"], EMPTY_YEAR).replace("mc_table-normal__1", "synthetic"), 2034],
    ];
    for (const [html, year] of listed)
      expect(refusal(() => readStatementRows(html, year))).toEqual([
        "statement-list-unknown",
        ["ACESLST01"],
      ]);
  });

  test("does not excuse another message, a missing message or the menu page", () => {
    expect(refusal(() => readStatementRows(page(RECENT, `${EMPTY_YEAR} (SYNTH01)`), 2034))).toEqual(
      ["statement-provider-message", ["ACESLST01", "SYNTH01"]],
    );
    expect(refusal(() => readStatementRows(page(RECENT), 2034))).toEqual([
      "statement-list-unknown",
      [],
    ]);
    expect(refusal(() => readStatementRows(page(RECENT, EMPTY_YEAR)))).toEqual([
      "statement-provider-message",
      ["ACESLST01"],
    ]);
  });
});
