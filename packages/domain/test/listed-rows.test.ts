// The change of a balance split by its bank's newly listed rows (ADR 0052,
// amendment of 2026-12-26). Every row, id, date and amount is invented.
import { describe, expect, test } from "bun:test";
import {
  LISTED_ROWS_REASONS,
  type ListedRow,
  type ListedRowsInput,
  type ListedRowsReason,
  type ListedSide,
  splitByListedRows,
} from "../src/listed-rows.ts";
import { decimalFromString, type Quantity } from "../src/values.ts";

const value = (text: string) => {
  const parsed = decimalFromString(text);
  if (!parsed.ok) throw new Error(text);
  return parsed.value;
};
const yen = (text: string, unitRef = "JPY"): Quantity => ({
  unitRef,
  value: { status: "exact", value: value(text), normalizationVersion: "exact-arith-v1" },
});
const MISSING: Quantity = { unitRef: "JPY", value: { status: "missing", reasonCode: "synthetic" } };
const row = (id: string, date: string, amount: string, fields: Partial<ListedRow> = {}) => ({
  ref: `transaction:${id}`,
  id,
  date,
  amount: yen(amount),
  description: `Synthetic ${id}`,
  balanceAfter: null,
  events: [],
  ...fields,
});
const START = [{ from: "2026-02-01", to: "2026-03-01" }];
const side = (
  amount: string,
  rows: ListedRow[],
  periods: ListedSide["periods"] = [{ from: "2026-02-01", to: "2026-03-31" }],
): ListedSide => ({
  balance: {
    ref: "balance:1",
    snapshotRef: `artifact:${periods === START ? 1 : 2}`,
    capturedAt: "2026-03-31T03:00:00Z",
    amount: yen(amount),
  },
  periods,
  rows,
});
const OLD = row("old", "2026-02-10", "300");
const split = (fields: Partial<ListedRowsInput>) =>
  splitByListedRows({
    start: side("1000", [OLD], START),
    end: side("1000", [OLD]),
    balanceAfterRow: false,
    ...fields,
  });
const reasonOf = (fields: Partial<ListedRowsInput>): ListedRowsReason | null => {
  const result = split(fields);
  return result.ok ? null : result.reason;
};

describe("the change of a balance by newly listed rows", () => {
  test("recorded and unrecorded rows, and what they leave", () => {
    const result = split({
      end: side("1250.50", [
        row("pay", "2026-03-20", "500.50"),
        row("card", "2026-03-15", "-200", { events: ["ev-b", "ev-a"] }),
        row("fee", "2026-03-10", "-100"),
        OLD,
      ]),
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.split.change).toEqual(yen("250.5"));
    expect(result.split.recorded).toEqual({ count: 1, total: yen("-200") });
    expect(result.split.unrecorded).toEqual({ count: 2, total: yen("400.5") });
    // Shown, never absorbed.
    expect(result.split.remainder).toEqual(yen("50"));
    expect(result.split.rows.map((entry) => [entry.ref, entry.events])).toEqual([
      ["transaction:pay", []],
      ["transaction:card", ["ev-a", "ev-b"]],
      ["transaction:fee", []],
    ]);
  });

  test("no new row is a sum of zero, not a reason", () => {
    const result = split({});
    if (!result.ok) throw new Error(result.reason);
    expect(result.split).toEqual({
      change: yen("0"),
      recorded: { count: 0, total: yen("0") },
      unrecorded: { count: 0, total: yen("0") },
      remainder: yen("0"),
      rows: [],
    });
  });

  test("a row the bank lists late counts by when it was listed, whatever its date", () => {
    const late = row("late", "2026-02-20", "-10");
    const result = split({ end: side("990", [OLD, late]) });
    expect(result.ok && result.split.unrecorded.count).toBe(1);
    expect(result.ok && result.split.remainder).toEqual(yen("0"));
    // A date the bank changed is still the same row.
    expect(reasonOf({ end: side("1000", [{ ...OLD, date: "2026-02-11" }]) })).toBeNull();
  });

  test("a list that may not show every row between the runs gives its reason", () => {
    const cases: [ListedRowsReason, Partial<ListedRowsInput>][] = [
      [
        "balance_unusable",
        {
          start: {
            ...side("1", [OLD], START),
            balance: { ...side("1", [], START).balance, amount: MISSING },
          },
        },
      ],
      [
        "balance_unusable",
        {
          start: {
            ...side("1", [OLD]),
            balance: { ...side("1", [], START).balance, amount: yen("1", "USD") },
          },
        },
      ],
      ["start_list_missing", { start: side("1000", [], START) }],
      ["end_list_missing", { end: side("1000", []) }],
      ["list_unreadable", { end: { ...side("1000", [OLD]), rows: null } }],
      ["list_unreadable", { end: side("1000", [OLD], null) }],
      ["list_unreadable", { end: side("1000", [OLD], [{ from: "2026-02-30", to: "2026-03-31" }]) }],
      ["list_unreadable", { end: side("1000", [OLD, OLD]) }],
      ["list_unreadable", { end: side("1000", [{ ...OLD, amount: MISSING }]) }],
      ["list_unreadable", { end: side("1000", [{ ...OLD, amount: yen("300", "USD") }]) }],
      ["list_unreadable", { end: side("1000", [{ ...OLD, date: "2026-02-31" }]) }],
      [
        "end_list_too_short",
        { end: side("1000", [OLD], [{ from: "2026-03-02", to: "2026-03-31" }]) },
      ],
      ["row_before_start_list", { end: side("1000", [OLD, row("older", "2026-01-31", "5")]) }],
      ["row_gone", { end: side("1000", [row("other", "2026-03-02", "5")]) }],
      ["row_changed", { end: side("1000", [{ ...OLD, amount: yen("301") }]) }],
    ];
    for (const [reason, fields] of cases)
      expect([reason, reasonOf(fields)]).toEqual([reason, reason]);
  });

  test("a row that left a shorter later list is not gone", () => {
    const old = row("ancient", "2026-02-01", "7");
    const end = side("1000", [OLD], [{ from: "2026-02-05", to: "2026-03-31" }]);
    expect(reasonOf({ start: side("1000", [OLD, old], START), end })).toBeNull();
  });

  test("monthly pages follow each other, or the list is not known whole", () => {
    const months = [
      { from: "2026-03-01", to: "2026-03-31" },
      { from: "2026-02-01", to: "2026-02-28" },
    ];
    expect(reasonOf({ end: side("1000", [OLD], months) })).toBeNull();
    // February's page is missing: a row of January could be gone unseen.
    const gapped = [months[0]!, { from: "2026-01-01", to: "2026-01-31" }];
    const march = row("march", "2026-03-05", "0");
    expect(reasonOf({ end: side("1000", [march], gapped) })).toBe("list_unreadable");
  });

  test("where the bank states the balance after a row, the newest must be the reported one", () => {
    const after = (text: string): ListedRow => ({ ...OLD, balanceAfter: value(text) });
    const both = (start: ListedRow, end: ListedRow) => ({
      balanceAfterRow: true,
      start: side("1000", [start], START),
      end: side("1000", [end]),
    });
    expect(reasonOf(both(after("1000.0"), after("1000")))).toBeNull();
    expect(reasonOf(both(after("999"), after("1000")))).toBe("start_balance_beyond_list");
    expect(reasonOf(both(after("1000"), after("999")))).toBe("end_balance_beyond_list");
    expect(reasonOf(both(after("1000"), OLD))).toBe("list_unreadable");
  });

  test("one capture on both dates compares nothing", () => {
    expect(reasonOf({ end: side("1000", [OLD], START) })).toBe("same_capture_as_start");
  });

  test("a new row only an event of unknown standing claims is on neither side", () => {
    const held = row("held", "2026-03-10", "-5", { events: null });
    expect(reasonOf({ end: side("995", [held, OLD]) })).toBe("row_claim_unplaced");
    // One the start list already had does not matter.
    expect(reasonOf({ end: side("1000", [{ ...OLD, events: null }]) })).toBeNull();
  });

  test("the reasons are distinct codes", () => {
    expect(new Set(LISTED_ROWS_REASONS).size).toBe(LISTED_ROWS_REASONS.length);
  });
});
