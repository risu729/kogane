// What a cash answer says each balance's change is made of by the bank's own
// list (src/query/listed-rows.ts; ADR 0052, amendment of 2026-12-26), over
// synthetic stores written in the shapes the two banks' parsers store. Every
// account, id, amount and date is invented.
import { describe, expect, test } from "bun:test";
import { validReconstructedState } from "../../observation-shared/src/reconstructed-state-contract.ts";
import { declaredAliasClass } from "../../domain/src/row-identity.ts";
import { LISTED_ROWS_BOUND, LISTED_ROWS_SQL } from "../../read-model/src/listed-rows.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import {
  DatedStore,
  type BalanceSpec,
  type TransactionSpec,
} from "../../read-model/test/dated-state-fixture.ts";
import {
  day,
  EconomicHistory,
  storeExecutor,
} from "../../read-model/test/economic-history-fixture.ts";
import {
  queryReconstructedState,
  type ReconstructedStateInput,
} from "../src/query/reconstructed-state.ts";
import {
  reconstructedStateWorlds,
  WORLD_BANK,
  WORLD_BROKER,
  WORLD_CARD,
  WORLD_FROM,
  WORLD_NO_GUARD,
  WORLD_TO,
} from "./reconstructed-state-world.ts";

const NOW = "2026-04-30T00:00:00.000Z";
const START_AT = "2026-03-01T03:00:00Z";
const END_AT = "2026-03-31T03:00:00Z";
const TOP = {
  source: "sbi-shinsei-bank",
  dataset: "top-accounts-balance-and-activity",
  parser: "sbi-shinsei-top-balances-and-activity",
};
const LIST = {
  source: TOP.source,
  dataset: "savings-activity",
  parser: "sbi-shinsei-savings-activity",
};
const SAVINGS = "acct-savings";
const PLACE = "sbi-shinsei:0001";
const input = (fields: Partial<ReconstructedStateInput> = {}): ReconstructedStateInput => ({
  accounts: [SAVINGS],
  from: WORLD_FROM,
  to: WORLD_TO,
  basis: "cash",
  cut: null,
  now: NOW,
  ...fields,
});
const exact = (coefficient: string) => ({
  unitRef: "JPY",
  value: { status: "exact", value: { coefficient, scale: 0 } },
});

const PERIODS = {
  start: { from: "2024-03-01", to: "2026-03-01" },
  end: { from: "2024-03-31", to: "2026-03-31" },
};
type Row = [id: string, date: string, amount: number | null, identityOrigin?: string];
const OLD: Row = ["r-old", "2026-02-10", 300];

/** A savings account read by two runs, each with its balance and its two-year list. */
function savings(
  start: readonly Row[],
  end: readonly Row[],
  minor: readonly [number, number] = [1_000, 1_000],
  balances: readonly BalanceSpec[] = [],
  ownListRun = false,
): { h: EconomicHistory; rows: number[][] } {
  const store = new DatedStore();
  const rows: number[][] = [];
  for (const [index, fetchedAt] of [START_AT, END_AT].entries()) {
    const period = index === 0 ? PERIODS.start : PERIODS.end;
    const top = store.capture({
      ...TOP,
      fetchedAt,
      balances: [
        { account: PLACE, metric: "account_balance", instrument: "JPY", minor: minor[index]! },
        ...balances,
      ],
    });
    store.identify(top, TOP.source, SAVINGS, "identified");
    const list = (key: string, transactions: TransactionSpec[]) =>
      store.capture({
        ...LIST,
        fetchedAt,
        artifactKey: key,
        transactions,
        ...(ownListRun ? {} : { inRun: top.run }),
      });
    rows.push(
      list(
        "savings-0001.json",
        (index === 0 ? start : end).map(([id, date, amount, identityOrigin]) => ({
          account: PLACE,
          id,
          date,
          amount,
          period,
          ...(identityOrigin === undefined ? {} : { identityOrigin }),
        })),
      ).transactions,
    );
    // Another account's page says nothing of this one, empty or not.
    list("savings-0002.json", []);
    list("savings-0003.json", [
      { account: "sbi-shinsei:0003", id: "r-other", date: "2026-02-01", amount: 9, period },
    ]);
  }
  return { h: new EconomicHistory(store), rows };
}

const answer = (h: EconomicHistory, fields: Partial<ReconstructedStateInput> = {}) =>
  queryReconstructedState(storeExecutor(h.db), input(fields));
const reasonOf = async (h: EconomicHistory) => (await answer(h)).listedRows!.map((e) => e.reason);

function adoptRow(
  h: EconomicHistory,
  claim: { observationId: number; alias?: ReturnType<typeof declaredAliasClass> },
  logged = true,
): void {
  h.adopt({
    eventId: "ev-row",
    revision: 1,
    legs: [{ subject: SAVINGS, amount: "200", role: "decrease", basis: "cash-movement" }],
    times: [["posting", day("2026-03-15")]],
    claims: [{ book: "cash-movement", ...claim }],
    knownAt: "2026-04-02T00:00:00.000Z",
    logged,
  });
}

describe("the change of a balance by the bank's list", () => {
  test("a monthly list: the settlement's row, the row nothing recorded, and nothing left", async () => {
    const h = reconstructedStateWorlds().get(WORLD_BANK)!;
    const result = await answer(h, { accounts: [WORLD_BANK] });
    expect(result.listedRows).toHaveLength(1);
    const [entry] = result.listedRows!;
    expect(entry).toMatchObject({
      accountId: WORLD_BANK,
      unitRef: "JPY",
      reason: null,
      start: { amount: exact("10000") },
      end: { amount: exact("8500") },
      split: {
        change: exact("-1500"),
        recorded: { count: 1, total: exact("-1000") },
        unrecorded: { count: 1, total: exact("-500") },
        remainder: exact("0"),
      },
    });
    expect(
      entry!.split!.rows.map((row) => [row.date, row.description, row.events, row.amount]),
    ).toMatchObject([
      ["2026-03-20", "Synthetic cash machine", [], exact("-500")],
      ["2026-03-15", "Synthetic card debit", ["ev-settle"], exact("-1000")],
    ]);
    // The fold is untouched: its difference is still a difference.
    expect(result.reconstruction!.cells[0]!.explanation.status).toBe("not_comparable");
    expect(result.manifest!.listedRowsRelease).toBe("listed-rows-v1");
    // Both months of each run, the empty one included.
    const [pin] = result.manifest!.listedRows;
    expect([pin![0], pin![1], pin![2].length, pin![3].length]).toEqual([WORLD_BANK, "JPY", 2, 2]);
    expect(validReconstructedState({ apiVersion: 2, ...result })).toBe(true);
  });

  test("a two-year list read with the balance, other accounts' pages left out", async () => {
    const { h, rows } = savings(
      [OLD],
      [["r-pay", "2026-03-20", 500], ["r-card", "2026-03-15", -200], OLD],
      [1_000, 1_310],
    );
    adoptRow(h, { observationId: rows[1]![1]! });
    const [entry] = (await answer(h)).listedRows!;
    expect(entry!.split).toMatchObject({
      change: exact("310"),
      recorded: { count: 1, total: exact("-200") },
      unrecorded: { count: 1, total: exact("500") },
      // Ten yen no row explains stay visible.
      remainder: exact("10"),
    });
    // At the cut before the event, the row was not recorded.
    const before = await answer(h, { cut: { coreEpoch: "core-epoch-1", instant: START_AT } });
    expect(before.listedRows![0]!.split!.recorded.count).toBe(0);
    expect(before.listedRows![0]!.split!.unrecorded.count).toBe(2);
  });

  test("a row claimed under another key counts as recorded by the bank's own id", async () => {
    const { h } = savings([OLD], [["r-card", "2026-03-15", -200], OLD], [1_000, 800]);
    const alias = declaredAliasClass({
      sourceId: TOP.source,
      parserName: TOP.parser,
      sourceAccount: PLACE,
      extra: { txnReferenceNo: "r-card" },
      accountId: SAVINGS,
    });
    expect(alias).not.toBeNull();
    const elsewhere = h.store.capture({
      ...LIST,
      fetchedAt: START_AT,
      transactions: [{ account: PLACE, id: "another-key", date: "2026-03-15", amount: -200 }],
    });
    adoptRow(h, { observationId: elsewhere.transactions[0]!, alias });
    const [entry] = (await answer(h)).listedRows!;
    expect(entry!.split!.rows.map((row) => row.events)).toEqual([["ev-row"]]);
  });

  test("a list that cannot be compared gives its reason", async () => {
    expect(await reasonOf(savings([], [OLD]).h)).toEqual(["start_list_missing"]);
    expect(await reasonOf(savings([OLD], []).h)).toEqual(["end_list_missing"]);
    expect(await reasonOf(savings([OLD], [["r-new", "2026-03-02", 1]]).h)).toEqual(["row_gone"]);
    expect(await reasonOf(savings([OLD], [["r-old", "2026-02-10", 301]]).h)).toEqual([
      "row_changed",
    ]);
    expect(await reasonOf(savings([OLD], [["r-new", "2026-03-02", null], OLD]).h)).toEqual([
      "list_unreadable",
    ]);
    const made: Row = ["r-made", "2026-03-02", 1, "row-fingerprint-occurrence"];
    expect(await reasonOf(savings([OLD], [made, OLD]).h)).toEqual(["list_unreadable"]);
  });

  test("one capture answering both dates compares nothing", async () => {
    const { h } = savings([OLD], [OLD]);
    const result = await answer(h, { from: "2026-03-05", to: "2026-03-25" });
    const [entry] = result.listedRows!;
    expect([entry!.reason, entry!.split]).toEqual(["same_capture_as_start", null]);
    expect(entry!.start).toEqual(entry!.end);
    expect(validReconstructedState({ apiVersion: 2, ...result })).toBe(true);
  });

  test("a row claimed by an event the log does not place is not called unrecorded", async () => {
    const { h, rows } = savings([OLD], [["r-card", "2026-03-15", -200], OLD], [1_000, 800]);
    adoptRow(h, { observationId: rows[1]![0]! }, false);
    const result = await answer(h);
    expect(result.reasons).toContain("knowledge_unlogged");
    expect(result.listedRows!.map((e) => e.reason)).toEqual(["row_claim_unplaced"]);
  });

  test("a supported bank before its first capture misses its balance, not its support", async () => {
    const { h, rows } = savings([OLD], [["r-card", "2026-03-15", -200], OLD]);
    adoptRow(h, { observationId: rows[1]![0]! });
    const result = await answer(h, { from: "2026-01-05", to: "2026-01-25" });
    expect(result.listedRows!.map((e) => e.reason)).toEqual(["start_balance_missing"]);
    expect(validReconstructedState({ apiVersion: 2, ...result })).toBe(true);
  });

  test("a list only another run read is not this balance's", async () => {
    const { h } = savings([OLD], [OLD], [1_000, 1_000], [], true);
    expect(await reasonOf(h)).toEqual(["start_list_missing"]);
  });

  test("a balance of a second unit has its own entry, and two of one unit are not chosen from", async () => {
    const usd = { account: PLACE, metric: "account_balance", instrument: "USD", minor: 100 };
    const two = await answer(savings([OLD], [OLD], [1_000, 1_000], [usd]).h);
    expect(two.listedRows!.map((e) => [e.unitRef, e.reason])).toEqual([
      ["JPY", null],
      ["USD", "list_unreadable"],
    ]);
    const twice = { ...usd, account: "sbi-shinsei:0009", instrument: "JPY" };
    expect(await reasonOf(savings([OLD], [OLD], [1_000, 1_000], [twice]).h)).toEqual([
      "balance_unusable",
    ]);
  });

  test("nothing is said of holdings, of a store without the guard, or of another account", async () => {
    const worlds = reconstructedStateWorlds();
    const broker = worlds.get(WORLD_BROKER)!;
    const held = await answer(broker, { accounts: [WORLD_BROKER], basis: "trade-date" });
    expect(held.reconstruction!.cells.length).toBeGreaterThan(0);
    expect(held.listedRows).toEqual([]);
    expect(held.manifest!.listedRows).toEqual([]);
    const bare = await answer(worlds.get(WORLD_NO_GUARD)!, { accounts: [WORLD_NO_GUARD] });
    expect(bare.listedRows).toBeNull();
    const card = await answer(worlds.get(WORLD_CARD)!, { accounts: [WORLD_CARD] });
    for (const entry of card.listedRows!) expect(entry.reason).toBe("bank_not_supported");
  });

  test("one statement for the scope, none when nothing is asked, and past the bound a reason", async () => {
    const worlds = reconstructedStateWorlds();
    const runs = async (h: EconomicHistory, fields: Partial<ReconstructedStateInput>) => {
      const inner = storeExecutor(h.db);
      let count = 0;
      const sql: SqlExecutor = {
        first: inner.first,
        all: <T>(text: string, args: readonly unknown[]) => {
          if (text === LISTED_ROWS_SQL) count += 1;
          return inner.all<T>(text, args);
        },
      };
      await queryReconstructedState(sql, input(fields));
      return count;
    };
    expect(await runs(savings([OLD], [OLD]).h, {})).toBe(1);
    expect(
      await runs(worlds.get(WORLD_BROKER)!, { accounts: [WORLD_BROKER], basis: "trade-date" }),
    ).toBe(0);

    const inner = storeExecutor(savings([OLD], [OLD]).h.db);
    const flooded: SqlExecutor = {
      first: inner.first,
      all: async <T>(text: string, args: readonly unknown[]) => {
        const rows = await inner.all<T>(text, args);
        return text === LISTED_ROWS_SQL
          ? Array.from({ length: LISTED_ROWS_BOUND + 1 }, () => rows[0]!)
          : rows;
      },
    };
    // The fold is answered all the same.
    const past = await queryReconstructedState(flooded, input());
    expect(past.listedRows!.map((e) => [e.reason, e.split])).toEqual([["list_too_long", null]]);
    expect(past.manifest!.listedRows).toEqual([]);
    expect(past.reconstruction).toEqual((await answer(savings([OLD], [OLD]).h)).reconstruction);
    expect(validReconstructedState({ apiVersion: 2, ...past })).toBe(true);
  });
});
