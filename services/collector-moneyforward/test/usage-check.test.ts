// The `bank-product` usage check (ADR 0152) over synthetic pages in the
// observed shapes (docs/sources/moneyforward.md).
import { describe, expect, test } from "bun:test";
import { usageCheckAnswers } from "../../../packages/collection/src/index";
import { moneyForwardRunPlan } from "../src/shared-collection";
import { bankProductReports } from "../src/usage-check";
import type { RawArtifact } from "../src/types";

const BANK = ["名称", "種類", "番号", "残高"];
const DEPOSITS = '<section id="portfolio_det_depo"><table class="table-depo"></table></section>';

function table(columns: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (tag: string, cells: readonly string[]) =>
    `<tr>${cells.map((value) => `<${tag}>${value}</${tag}>`).join("")}</tr>`;
  return `<table class="table table-bordered"><thead>${line("th", columns)}</thead><tbody>${rows
    .map((cells) => line("td", cells))
    .join("")}</tbody></table>`;
}

function detail(form: string, rest = DEPOSITS): string {
  return `<html><body><section class="accounts-form">${form}</section>${rest}</body></html>`;
}

/** A bank page whose rows have these `[種類, 残高]`. */
function bank(rows: readonly (readonly [string, string])[], rest = DEPOSITS): string {
  return detail(
    table(
      BANK,
      rows.map(([kind, balance]) => ["Synthetic", kind, "000", balance]),
    ),
    rest,
  );
}

function pages(...bodies: string[]): RawArtifact[] {
  return bodies.map((body, index) => ({
    dataset: "account-detail",
    filename: `account-detail-${String(index + 1).padStart(2, "0")}.html`,
    mediaType: "text/html",
    body,
  }));
}

function answer(status: "success" | "partial" | "failed", ...bodies: string[]) {
  return usageCheckAnswers({ reports: bankProductReports(status, pages(...bodies)) });
}

const ORDINARY = bank([
  ["残高別普通", "1,000円"],
  ["外貨", "20円"],
]);

describe("bank-product", () => {
  test("ordinary deposits only are unused, with an amount or without one", () => {
    const rows = [
      ORDINARY,
      bank([["普通", "1円"]]),
      bank([
        ["円普通預金", "-"],
        ["外貨普通預金", "-"],
      ]),
    ];
    expect(answer("success", ...rows)).toEqual([
      { check: "bank-product", scope: "", result: "unused" },
    ]);
  });

  test("one other kind at one bank is in use, also when its amount is not shown", () => {
    for (const row of [
      ["定期預金", "5,000円"],
      ["外貨定期預金", "-"],
      ["カードローン", "-3,000円"],
      ["投資信託", "10円"],
    ] as const) {
      const [first] = answer("success", ORDINARY, bank([["普通", "1円"], row]));
      expect(first?.result).toBe("in_use");
    }
  });

  test("a kind that holds nothing is unused", () => {
    expect(answer("success", bank([["定期預金", "0円"]]))[0]?.result).toBe("unused");
  });

  test("PRESTIA's term deposit is known there, and nowhere else", () => {
    const term = ["外貨定期預金", "9円"] as const;
    const own = ["プレスティア マルチマネー口座円普通預金", "-"] as const;
    expect(answer("success", bank([own, term]))[0]?.result).toBe("unused");
    expect(answer("success", bank([["円普通預金", "-"], term]))[0]?.result).toBe("in_use");
  });

  test("a product section other than the deposits is in use on a bank's page", () => {
    const fund = `${DEPOSITS}<section id="portfolio_det_mf"></section>`;
    expect(answer("success", bank([["普通", "1円"]], fund))[0]?.result).toBe("in_use");
  });

  test("a securities account and a card are left to their own collectors", () => {
    const securities = bank(
      [
        ["証券口座", "1円"],
        ["証券口座(外貨建)", "2円"],
      ],
      '<section id="portfolio_det_eq"></section>',
    );
    const card = detail(
      table(
        ["名称", "種類", "番号", "引き落とし予定額"],
        [["Synthetic", "Synthetic card", "", "-", "-"]],
      ),
      '<section id="portfolio_det_po"></section>',
    );
    expect(answer("success", securities, card, ORDINARY)[0]?.result).toBe("unused");
  });

  test("an unknown shape is unreadable, unless another page shows a product", () => {
    const renamed = detail(table(["名称", "種別", "番号", "残高"], [["a", "b", "c", "1円"]]));
    for (const body of [
      renamed,
      detail(table(BANK, [])),
      detail(table(BANK, [["a", "普通", "1円"]])),
      detail(""),
      "<html><body>signed out</body></html>",
      "",
    ]) {
      expect(answer("success", ORDINARY, body)[0]?.result).toBe("unreadable");
      expect(answer("success", bank([["定期預金", "1円"]]), body)[0]?.result).toBe("in_use");
    }
  });

  test("a run that did not finish never answers unused", () => {
    expect(answer("partial", ORDINARY)[0]?.result).toBe("unreadable");
    expect(answer("partial", bank([["定期預金", "1円"]]))[0]?.result).toBe("in_use");
    expect(answer("success")).toEqual([]);
  });

  test("the run's terminal carries the answer beside its own report, and no page text", async () => {
    const run = (status: "success" | "failed") =>
      moneyForwardRunPlan({
        schemaVersion: "moneyforward-worker-poc-v1",
        runId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
        startedAt: "2026-09-11T21:15:00.000Z",
        completedAt: "2026-09-11T21:17:00.000Z",
        status,
        accountDetailCount: 1,
        monthlyFragmentCount: 0,
        artifacts: pages(bank([["定期預金", "5,000円"]])),
        failures: [],
      });
    const plan = await run("success");
    expect(plan.run.reports).toEqual([
      { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome: "success" },
      {
        reportRef: "usage-check.bank-product",
        reportKind: "usage-check",
        scope: "run",
        outcome: "partial",
      },
    ]);
    expect(plan.run.providerOutcome).toBe("success");
    expect((await run("failed")).run.reports).toHaveLength(1);
  });
});
