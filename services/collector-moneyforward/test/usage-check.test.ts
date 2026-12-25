// The `bank-product` usage check (ADR 0152) over synthetic pages in the
// observed shapes (docs/sources/moneyforward.md).
import { describe, expect, test } from "bun:test";
import { usageCheckAnswers } from "../../../packages/collection/src/index";
import type { MoneyForwardAccountIdentities } from "../src/account-identity";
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

/** The opaque identity of the account at `ordinal`. */
const scope = (ordinal: number) => `moneyforward-account-v2-${String(ordinal).repeat(64)}`;

function derived(count: number): MoneyForwardAccountIdentities {
  const ordinals = Array.from({ length: count }, (_, index) => index + 1);
  return {
    status: "derived",
    byOrdinal: new Map(
      ordinals.map((ordinal) => [String(ordinal).padStart(2, "0"), scope(ordinal)]),
    ),
  };
}

/** Each page's result by its position; an account the check leaves out has none. */
function results(...bodies: string[]): Record<number, string> {
  const reports = bankProductReports(pages(...bodies), derived(bodies.length));
  const answers = usageCheckAnswers({ reports });
  expect(answers.every((entry) => entry.check === "bank-product")).toBe(true);
  return Object.fromEntries(
    bodies.flatMap((_, index) => {
      const found = answers.filter((entry) => entry.scope === scope(index + 1));
      expect(found.length).toBeLessThan(2);
      return found.map((entry) => [index + 1, entry.result]);
    }),
  );
}

const ORDINARY = bank([
  ["残高別普通", "1,000円"],
  ["外貨", "20円"],
]);

describe("bank-product", () => {
  test("ordinary deposits only are unused, with an amount or without one", () => {
    const missing = bank([
      ["円普通預金", "-"],
      ["外貨普通預金", "-"],
    ]);
    expect(results(ORDINARY, bank([["残高別普通（総合）", "0円"]]), missing)).toEqual({
      1: "unused",
      2: "unused",
      3: "unused",
    });
  });

  test("another kind is in use at that bank alone, also when its amount is not shown", () => {
    for (const row of [
      ["定期預金", "5,000円"],
      ["外貨定期預金", "-"],
      ["カードローン", "-3,000円"],
      ["投資信託", "10円"],
    ] as const) {
      expect(results(ORDINARY, bank([["普通", "1円"], row]))).toEqual({ 1: "unused", 2: "in_use" });
    }
  });

  test("a kind that holds nothing is unused, and an overdrawn ordinary deposit is in use", () => {
    expect(results(bank([["定期預金", "0円"]]), bank([["普通", "-3,000円"]]))).toEqual({
      1: "unused",
      2: "in_use",
    });
  });

  test("PRESTIA's term deposit is known there, and nowhere else", () => {
    const term = ["外貨定期預金", "9円"] as const;
    const own = ["プレスティア マルチマネー口座円普通預金", "-"] as const;
    expect(results(bank([own, term]), bank([["円普通預金", "-"], term]))).toEqual({
      1: "unused",
      2: "in_use",
    });
  });

  test("a product section other than the deposits is in use on a bank's page", () => {
    const fund = `${DEPOSITS}<section id="portfolio_det_mf"></section>`;
    expect(results(bank([["普通", "1円"]], fund))).toEqual({ 1: "in_use" });
  });

  test("a securities account and a card get no answer: their own collectors watch them", () => {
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
    expect(results(securities, card, ORDINARY)).toEqual({ 3: "unused" });
  });

  test("an unknown shape is unreadable, and leaves the other accounts' answers", () => {
    const renamed = detail(table(["名称", "種別", "番号", "残高"], [["a", "b", "c", "1円"]]));
    for (const body of [
      renamed,
      detail(table(BANK, [])),
      detail(table(BANK, [["a", "普通", "1円"]])),
      detail(""),
      "<html><body>signed out</body></html>",
      "",
    ]) {
      expect(results(ORDINARY, body)).toEqual({ 1: "unused", 2: "unreadable" });
    }
  });

  test("a page cut short is unreadable: the rest may name a product", () => {
    for (const end of ["</td>", "</table>", "</section>", "</body>", "</html>"]) {
      const cut = ORDINARY.slice(0, ORDINARY.indexOf(end));
      expect(results(cut)).toEqual({ 1: "unreadable" });
    }
  });

  test("a page the check fails on is unreadable and does not stop the run", () => {
    const nested = detail("<div>".repeat(200_000));
    expect(results(nested, ORDINARY)).toEqual({ 1: "unreadable", 2: "unused" });
  });

  test("without an account identity there is no scope to answer under", () => {
    expect(
      bankProductReports(pages(ORDINARY), { status: "unavailable", code: "identity_incomplete" }),
    ).toEqual([]);
  });

  test("the terminal carries the answer beside its own report, and nothing of the page", async () => {
    const inputs =
      '<input name="account[id_hash]" value="synthetic-a"><input name="service[id]" value="1">';
    const run = (status: "success" | "failed") =>
      moneyForwardRunPlan({
        schemaVersion: "moneyforward-worker-poc-v1",
        runId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
        startedAt: "2026-09-11T21:15:00.000Z",
        completedAt: "2026-09-11T21:17:00.000Z",
        status,
        accountDetailCount: 1,
        monthlyFragmentCount: 0,
        artifacts: pages(bank([["定期預金", "5,000円"]], `${DEPOSITS}${inputs}`)),
        failures: [],
      });
    const { run: plan } = await run("success");
    expect(plan.units).toHaveLength(1);
    expect(plan.units[0]!.unitKey).toMatch(/^moneyforward-account-v2-[0-9a-f]{64}$/u);
    expect(plan.reports).toEqual([
      { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome: "success" },
      {
        reportRef: `usage-check.bank-product.${plan.units[0]!.unitKey}`,
        reportKind: "usage-check",
        scope: "run",
        outcome: "partial",
      },
    ]);
    expect(plan.providerOutcome).toBe("success");
    expect((await run("failed")).run.reports).toHaveLength(1);
  });
});
