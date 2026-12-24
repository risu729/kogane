// Parser for the `foreign-cash-balances` dataset stored by
// poc/sbi-securities-worker: the GraphQL `data` object of
// GetForeignCashBalance, i.e.
// `{ listForeignScheduleCashBalances: { foreignCashBalances: [
//      { accountKind, currencyCashBalances: [
//          { currencyCode, foreignScheduleCashBalances: [
//              { businessDate daysLater buyPossibleAmount keepCash
//                transferPossibleAmount remainingBuyPossibleAmount
//                amountPayValue } ] } ] } ] } }`.
//
// Balances are measurements, not columns (docs/design.md): the row of SBI's
// current business day (`daysLater` 0) yields one balance observation per
// provider metric, keyed by (source_account, metric, instrument, as_of),
// append-only. The rows of later business days state what SBI expects on days
// that have not come, not what is held, so they yield no observation (0.2.3):
// each observation carries them unread in `extra.laterDays`.
//
// Structures this parser does not recognize are never skipped quietly — each
// one produces a warning naming its locator, because a silently dropped
// container could be an entire account. The same event is recorded as a
// typed issue whose impact, not its wording, decides whether the container
// still counts as a complete snapshot (contract v2, coverage.ts).

import type { ArtifactMeta, Observation, Parser, ParseResult } from "../types.ts";
import { parseLocalDate } from "../../../domain/src/time.ts";
import { containerClaim, ParseDiagnostics } from "./coverage.ts";
import { decimalText, decimalToMinorUnits, decodeUtf8, isObject } from "./util.ts";

const SOURCE_ACCOUNT = "sbi-securities:foreign";
const CONTAINER = "json:$.listForeignScheduleCashBalances.foreignCashBalances";

const METRIC_FIELDS: readonly { field: string; metric: string }[] = [
  { field: "buyPossibleAmount", metric: "buy_possible_amount" },
  { field: "keepCash", metric: "keep_cash" },
  { field: "transferPossibleAmount", metric: "transfer_possible_amount" },
  { field: "remainingBuyPossibleAmount", metric: "remaining_buy_possible_amount" },
  { field: "amountPayValue", metric: "amount_pay_value" },
];

/**
 * The metrics the provider states as an empty string on schedule rows it
 * otherwise fills (docs/sources/sbi-securities.md, 2026-12-24). The row was
 * read and says it has no value here, so nothing is missing from the
 * container: the metric is a field-level gap, never zero. In any other metric
 * an empty string stays an unreadable value.
 */
const BLANK_METRIC_FIELDS: ReadonlySet<string> = new Set([
  "transferPossibleAmount",
  "amountPayValue",
]);

/** Whether a schedule row is for a business day after SBI's current one. */
function isLaterDay(row: Record<string, unknown>): boolean {
  const daysLater = row["daysLater"];
  return typeof daysLater === "number" && Number.isSafeInteger(daysLater) && daysLater > 0;
}

/** Copy an object without the child collection the caller walks separately. */
function withoutChild(value: Record<string, unknown>, child: string): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key !== child) copy[key] = entry;
  }
  return copy;
}

export const sbiForeignCashBalances: Parser = {
  name: "sbi-foreign-cash-balances",
  // 0.2.2: a stated `businessDate` that is not a calendar `YYYY-MM-DD` date
  // gives no as_of and a membership issue; every valid date reads as in 0.2.1.
  // 0.2.3: an empty `transferPossibleAmount` or `amountPayValue` is a stated
  // blank that no longer makes the capture partial, and only the current
  // business day's row gives observations, one `keep_cash` per currency.
  version: "0.2.3",

  accepts(artifact: ArtifactMeta): boolean {
    return artifact.sourceId === "sbi-securities" && artifact.dataset === "foreign-cash-balances";
  },

  parse(bytes: Uint8Array, artifact: ArtifactMeta): ParseResult {
    const body: unknown = JSON.parse(decodeUtf8(bytes));
    const list = isObject(body) ? body["listForeignScheduleCashBalances"] : undefined;
    const accounts = isObject(list) ? list["foreignCashBalances"] : undefined;
    if (!Array.isArray(accounts)) {
      throw new Error(`artifact ${artifact.sha256} is not a GetForeignCashBalance data object`);
    }
    const diagnostics = new ParseDiagnostics();
    // A container that cannot be walked may hide an entire account, so its
    // loss breaks membership; an unmodelled sibling or a decimal kept as text
    // loses nothing.
    const skipped = (
      code: "container_unreadable" | "row_unreadable",
      locator: string,
      message: string,
    ) => diagnostics.report({ code, locator, severity: "error", impact: "membership", message });
    const observations: Observation[] = [];
    accounts.forEach((account: unknown, accountIndex: number) => {
      const accountLocator = `${CONTAINER}[${accountIndex}]`;
      if (!isObject(account)) {
        skipped(
          "container_unreadable",
          accountLocator,
          `${accountLocator}: expected an object, got ${typeof account}; nothing could be read from it`,
        );
        return;
      }
      const currencies = account["currencyCashBalances"];
      if (!Array.isArray(currencies)) {
        skipped(
          "container_unreadable",
          `${accountLocator}.currencyCashBalances`,
          `${accountLocator}.currencyCashBalances: expected an array, got ${typeof currencies}; the whole account was skipped`,
        );
        return;
      }
      currencies.forEach((currencyEntry: unknown, currencyIndex: number) => {
        const currencyLocator = `${accountLocator}.currencyCashBalances[${currencyIndex}]`;
        if (!isObject(currencyEntry)) {
          skipped(
            "container_unreadable",
            currencyLocator,
            `${currencyLocator}: expected an object, got ${typeof currencyEntry}; skipped`,
          );
          return;
        }
        const currencyCode =
          typeof currencyEntry["currencyCode"] === "string"
            ? currencyEntry["currencyCode"]
            : undefined;
        if (currencyCode === undefined) {
          skipped(
            "container_unreadable",
            currencyLocator,
            `${currencyLocator} omitted currencyCode; skipped`,
          );
          return;
        }
        const schedule = currencyEntry["foreignScheduleCashBalances"];
        if (!Array.isArray(schedule)) {
          skipped(
            "container_unreadable",
            `${currencyLocator}.foreignScheduleCashBalances`,
            `${currencyLocator}.foreignScheduleCashBalances: expected an array, got ${typeof schedule}; skipped`,
          );
          return;
        }
        const laterDays = schedule.filter((row: unknown) => isObject(row) && isLaterDay(row));
        let currentDays = 0;
        let daysUnread = false;
        schedule.forEach((row: unknown, rowIndex: number) => {
          const locator = `${currencyLocator}.foreignScheduleCashBalances[${rowIndex}]`;
          if (!isObject(row)) {
            skipped(
              "row_unreadable",
              locator,
              `${locator}: expected an object, got ${typeof row}; skipped`,
            );
            daysUnread = true;
            return;
          }
          if (isLaterDay(row)) return;
          if (row["daysLater"] !== 0) {
            daysUnread = true;
            skipped(
              "row_unreadable",
              `${locator}.daysLater`,
              `${locator}.daysLater: not a count of days, so the row may be any day's; skipped`,
            );
            return;
          }
          currentDays += 1;
          // as_of ranks the latest balance by text. On a day off SBI's current
          // business day is the next one, so the date may be ahead. Only the observed calendar `YYYY-MM-DD`
          // is one; any other stated value is read as no date and breaks the
          // container, never stored as if it were a date (0.2.2). A row that
          // states no `businessDate` at all is read as before.
          const businessDate = row["businessDate"];
          const asOf =
            typeof businessDate === "string" && parseLocalDate(businessDate) !== null
              ? businessDate
              : undefined;
          if (businessDate !== undefined && asOf === undefined) {
            skipped(
              "row_unreadable",
              `${locator}.businessDate`,
              `${locator}.businessDate: not a calendar YYYY-MM-DD date; the row's balances carry no as_of`,
            );
          }
          // Fields of the enclosing account and currency entry are carried on
          // every observation, so an unmodelled sibling (a balance the schema
          // does not know about yet) is never lost.
          const context = {
            account: withoutChild(account, "currencyCashBalances"),
            currencyEntry: withoutChild(currencyEntry, "foreignScheduleCashBalances"),
            row: { ...row },
            ...(laterDays.length > 0 ? { laterDays } : {}),
          };
          const unmodelled = Object.keys(row).filter(
            (key) =>
              key !== "businessDate" &&
              key !== "daysLater" &&
              !METRIC_FIELDS.some((entry) => entry.field === key),
          );
          if (unmodelled.length > 0) {
            diagnostics.report({
              code: "unknown_fields_preserved",
              locator,
              severity: "info",
              impact: "none",
              message: `${locator}: fields not modelled as metrics were kept only in extra: ${unmodelled.join(", ")}`,
            });
          }
          for (const { field, metric } of METRIC_FIELDS) {
            const value = row[field];
            if (value === undefined || value === null) {
              // The balance itself: a complete capture without it would
              // replace the last known cash with nothing.
              if (field === "keepCash")
                skipped(
                  "row_unreadable",
                  `${locator}.${field}`,
                  `${locator}.${field}: the current day states no cash balance`,
                );
              continue;
            }
            if (value === "" && BLANK_METRIC_FIELDS.has(field)) {
              // `note`, not `report`: the snapshot policy of this dataset
              // still reads warning text, and nothing was lost.
              diagnostics.note({
                code: "row_unreadable",
                locator: `${locator}.${field}`,
                severity: "info",
                impact: "field",
                message: "sbi_foreign_cash_metric_blank",
              });
              continue;
            }
            const decimal = decimalText(value);
            if (!decimal) {
              // The balance for this metric is missing from the container.
              skipped(
                "row_unreadable",
                `${locator}.${field}`,
                `${locator}.${field}: ${JSON.stringify(value)} is not an exact decimal`,
              );
              continue;
            }
            const minor = decimalToMinorUnits(decimal.text, currencyCode);
            if (minor === undefined) {
              diagnostics.report({
                code: "exact_decimal_without_minor_units",
                locator: `${locator}.${field}`,
                severity: "info",
                impact: "none",
                message: `${locator}.${field}: ${decimal.text} has no exact ${currencyCode} minor-unit form; kept as text`,
              });
            }
            observations.push({
              kind: "balance",
              sourceAccount: SOURCE_ACCOUNT,
              metric,
              ...(minor !== undefined ? { amountMinor: minor } : {}),
              amountText: decimal.text,
              amountScale: decimal.scale,
              instrument: currencyCode,
              ...(asOf !== undefined ? { asOf } : {}),
              rawLocator: `${locator}.${field}`,
              extra: context,
            });
          }
        });
        // Without exactly one row for the current day there is no balance of
        // today, or there are two. An empty schedule is read as before.
        if (schedule.length > 0 && !daysUnread && currentDays !== 1) {
          skipped(
            "container_unreadable",
            `${currencyLocator}.foreignScheduleCashBalances`,
            `${currencyLocator}.foreignScheduleCashBalances: ${currentDays} rows for the current day, expected 1`,
          );
        }
      });
    });
    return {
      observations,
      warnings: diagnostics.warnings,
      issues: diagnostics.issues,
      coverage: [
        containerClaim({
          artifact,
          issues: diagnostics.issues,
          observedCount: observations.length,
          evidenceRefs: [CONTAINER],
        }),
      ],
    };
  },
};
