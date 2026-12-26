// What a balance's change is made of, by the bank's own transaction list (ADR
// 0052, amendment of 2026-12-26; docs/reconstructed-state.md, "The change by
// the bank's list"). Two collection runs each read a balance and the
// account's list; the rows the later list has and the earlier one had not are
// split into those an adopted event claims and those nothing recorded yet,
// and their sum is compared with the change of the balance.
//
// It uses no date of an event and creates none: a remainder is shown, never
// absorbed (INV05), and a list that may not show every row between the two
// runs gives a closed reason instead of a sum. A row counts once, by the
// bank's own id (INV06).
import { daysFromCivil, parseLocalDate } from "./time.ts";
import {
  compareDecimals,
  type ExactDecimal,
  type Quantity,
  subtractQuantities,
  sumQuantities,
} from "./values.ts";

/** Pinned in the manifest: change it with any change of what is counted or refused. */
export const LISTED_ROWS_RELEASE = "listed-rows-v1";

/** Why a change is not split; `null` only when it is. */
export const LISTED_ROWS_REASONS = [
  /** No rule says how this account's bank list and balance belong together. */
  "bank_not_supported",
  "start_balance_missing",
  "end_balance_missing",
  /** Two balances of the account and unit, or one without an exact value. */
  "balance_unusable",
  /** The run that read the balance stored no row of the account's list. */
  "start_list_missing",
  "end_list_missing",
  /** A row without an id, a date or an exact amount, or a list without its period. */
  "list_unreadable",
  /** The balance is not the one the newest listed row states: something moved after the list. */
  "start_balance_beyond_list",
  "end_balance_beyond_list",
  /** The later list does not reach back to the earlier one. */
  "end_list_too_short",
  /** A row the earlier list lacks is older than what that list covers. */
  "row_before_start_list",
  /** A row of the earlier list is missing from the later one's own period. */
  "row_gone",
  "row_changed",
] as const;
export type ListedRowsReason = (typeof LISTED_ROWS_REASONS)[number];

/** One row of a bank's list, as its parser stored it. */
export interface ListedRow {
  ref: string;
  /** The bank's own id of the row, unique within the account. */
  id: string;
  /** The date the bank lists it under (`YYYY-MM-DD`). */
  date: string;
  /** Signed: money in is positive. */
  amount: Quantity;
  description: string | null;
  /** The balance the bank states after the row, where it states one. */
  balanceAfter: ExactDecimal | null;
  /** The events in force at the cut that claim the row. */
  events: string[];
}

export interface ListedBalance {
  ref: string;
  snapshotRef: string;
  capturedAt: string;
  amount: Quantity;
}

/** The balance and the list one collection run read. */
export interface ListedSide {
  balance: ListedBalance;
  /** The periods the run's list pages cover, both days included; null when one is not stated. */
  periods: { from: string; to: string }[] | null;
  /** Newest first; null when a stored row could not be read. */
  rows: ListedRow[] | null;
}

export interface ListedRowsInput {
  start: ListedSide;
  end: ListedSide;
  /** The bank states the balance after each row, so the newest one must be the reported balance. */
  balanceAfterRow: boolean;
}

export interface ListedTotal {
  count: number;
  total: Quantity;
}
export interface ListedRowsSplit {
  /** Reported end minus reported start. */
  change: Quantity;
  /** The new rows an adopted event claims, and those none does. */
  recorded: ListedTotal;
  unrecorded: ListedTotal;
  /** `change` minus both totals: zero when the rows add up to the change. */
  remainder: Quantity;
  /** The new rows, newest first. */
  rows: Pick<ListedRow, "ref" | "date" | "amount" | "description" | "events">[];
}
export type ListedRowsResult =
  | { ok: true; split: ListedRowsSplit }
  | { ok: false; reason: ListedRowsReason };

const dayNumber = (date: string): number | null => {
  const parsed = parseLocalDate(date);
  return parsed === null ? null : daysFromCivil(parsed);
};

/** The newest stretch of days the periods cover without a gap, as day numbers. */
function newestStretch(
  periods: readonly { from: string; to: string }[],
): { from: number; to: number } | null {
  const days = periods.map(({ from, to }) => ({ from: dayNumber(from), to: dayNumber(to) }));
  let stretch: { from: number; to: number } | null = null;
  for (const { from, to } of days.sort((a, b) => (b.to ?? 0) - (a.to ?? 0))) {
    if (from === null || to === null || from > to) return null;
    if (stretch === null) stretch = { from, to };
    else if (to >= stretch.from - 1) stretch.from = Math.min(stretch.from, from);
    else break;
  }
  return stretch;
}

interface ReadRow extends ListedRow {
  day: number;
  value: ExactDecimal;
}
interface ReadSide {
  covered: { from: number; to: number };
  rows: Map<string, ReadRow>;
}

function readSide(side: ListedSide, balanceAfterRow: boolean): ReadSide | "unreadable" | "beyond" {
  const covered = side.periods === null ? null : newestStretch(side.periods);
  if (covered === null || side.rows === null) return "unreadable";
  const rows = new Map<string, ReadRow>();
  for (const row of side.rows) {
    const day = dayNumber(row.date);
    // One id twice in one run's list: nothing says which of the two is the row.
    if (
      day === null ||
      row.id === "" ||
      rows.has(row.id) ||
      row.amount.unitRef !== side.balance.amount.unitRef ||
      row.amount.value.status !== "exact"
    )
      return "unreadable";
    rows.set(row.id, { ...row, day, value: row.amount.value.value });
  }
  if (!balanceAfterRow) return { covered, rows };
  const newest = side.rows[0];
  const reported = side.balance.amount.value;
  if (newest === undefined || newest.balanceAfter === null || reported.status !== "exact")
    return "unreadable";
  // Older than the covered days, it may not be the newest row there is.
  return rows.get(newest.id)!.day >= covered.from &&
    compareDecimals(newest.balanceAfter, reported.value) === 0
    ? { covered, rows }
    : "beyond";
}

const exact = (result: ReturnType<typeof sumQuantities>): Quantity => {
  // Every operand was checked: one unit, exact values.
  if (!result.ok) throw new Error(`listed_rows_${result.error.code}`);
  return result.quantity;
};

/** The change between two runs split by the rows newly listed, or why it is not. */
export function splitByListedRows(input: ListedRowsInput): ListedRowsResult {
  const refuse = (reason: ListedRowsReason): ListedRowsResult => ({ ok: false, reason });
  const { start, end } = input;
  const unitRef = end.balance.amount.unitRef;
  if (
    start.balance.amount.unitRef !== unitRef ||
    start.balance.amount.value.status !== "exact" ||
    end.balance.amount.value.status !== "exact"
  )
    return refuse("balance_unusable");
  if (start.rows?.length === 0) return refuse("start_list_missing");
  if (end.rows?.length === 0) return refuse("end_list_missing");
  const before = readSide(start, input.balanceAfterRow);
  const after = readSide(end, input.balanceAfterRow);
  if (before === "unreadable" || after === "unreadable") return refuse("list_unreadable");
  if (before === "beyond") return refuse("start_balance_beyond_list");
  if (after === "beyond") return refuse("end_balance_beyond_list");
  if (after.covered.from > before.covered.to) return refuse("end_list_too_short");
  for (const [id, row] of before.rows) {
    const later = after.rows.get(id);
    if (later === undefined) {
      if (row.day >= after.covered.from) return refuse("row_gone");
    } else if (compareDecimals(later.value, row.value) !== 0) return refuse("row_changed");
  }
  const added = [...after.rows.values()].filter((row) => !before.rows.has(row.id));
  if (added.some((row) => row.day < before.covered.from)) return refuse("row_before_start_list");
  added.sort((a, b) => b.day - a.day);
  const total = (rows: readonly ListedRow[]): ListedTotal => ({
    count: rows.length,
    total: exact(
      sumQuantities(
        unitRef,
        rows.map((row) => row.amount),
      ),
    ),
  });
  const recorded = total(added.filter((row) => row.events.length > 0));
  const unrecorded = total(added.filter((row) => row.events.length === 0));
  const change = exact(subtractQuantities(end.balance.amount, start.balance.amount));
  return {
    ok: true,
    split: {
      change,
      recorded,
      unrecorded,
      remainder: exact(
        subtractQuantities(exact(subtractQuantities(change, recorded.total)), unrecorded.total),
      ),
      rows: added.map(({ ref, date, amount, description, events }) => ({
        ref,
        date,
        amount,
        description,
        events: [...events].sort(),
      })),
    },
  };
}
