// Each card's next bill and whether its debit account covers it (ADR 0114,
// 2026-11-19 amendment). Every card, account, amount and date is made up.
import { describe, expect, test } from "bun:test";
import {
  compactQuantity,
  COVERS_UNKNOWN_REASONS,
  upcomingCardBills,
  wantsInstitutionTotal,
  type UpcomingAccountInput,
  type UpcomingCardInput,
  type UpcomingDebitAccount,
  type UpcomingInstitutionTotal,
} from "../src/card-upcoming-bills.ts";
import { absentQuantity, exactQuantity, integerDecimal, type Quantity } from "../src/values.ts";

const DATE = "2098-03-20";
const yen = (value: number): Quantity => exactQuantity("JPY", integerDecimal(value), "decimal-v1");

function account(key: string | null): UpcomingDebitAccount {
  return key === null
    ? {
        answer: "unknown",
        key: null,
        account: null,
        sourceAccount: null,
        label: null,
        since: null,
        codes: ["no_debit_account_evidence"],
      }
    : {
        answer: "accepted-settlement",
        key: "entity:" + key,
        account: key,
        sourceAccount: "smbc-bank:" + key,
        label: "Synthetic " + key,
        since: "2098-02-26",
        codes: [],
      };
}

function card(
  name: string,
  statement: UpcomingCardInput["statement"],
  key: string | null,
  settledPeriods: string[] = [],
): UpcomingCardInput {
  return {
    card: { source: "vpass", sourceAccount: "vpass:" + name, label: null },
    statement,
    settledPeriods,
    debitAccount: account(key),
  };
}
const bill = (paymentDate: string | null, amount: Quantity, period = "2098-03") => ({
  period,
  paymentDate,
  amount,
});
const balance = (
  value: Quantity,
  capturedAt: string | null = "2098-03-19T01:00:00.000Z",
  previousDebit: string | null = "2098-02-26",
): UpcomingAccountInput => ({
  balances: new Map([[value.unitRef, { balance: value, capturedAt }]]),
  previousDebit,
});

describe("which statements are bills", () => {
  test("a statement due today or later is a bill; every other card says why, never a zero", () => {
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("due-today", bill(DATE, yen(100)), "a"),
        card("due-later", bill("2098-03-27", yen(200)), "a"),
        card("past", bill("2098-02-27", yen(300), "2098-02"), "a"),
        card("undated", bill(null, yen(400)), "a"),
        card("none", null, null),
        card("settled", bill("2098-03-27", yen(500)), "a", ["2098-03"]),
      ],
      accounts: new Map([["entity:a", balance(yen(1000))]]),
    });
    expect(answer.bills.map((item) => [item.card.sourceAccount, item.debitDate])).toEqual([
      ["vpass:due-today", DATE],
      ["vpass:due-later", "2098-03-27"],
    ]);
    expect(answer.notListed).toEqual([
      { card: "vpass:none", source: "vpass", reason: "no_statement", last: null },
      {
        card: "vpass:past",
        source: "vpass",
        reason: "no_statement_due",
        last: { period: "2098-02", debitDate: "2098-02-27" },
      },
      {
        card: "vpass:settled",
        source: "vpass",
        reason: "statement_settled",
        last: { period: "2098-03", debitDate: "2098-03-27" },
      },
      {
        card: "vpass:undated",
        source: "vpass",
        reason: "payment_date_not_published",
        last: { period: "2098-03", debitDate: null },
      },
    ]);
    // A bill carries the debit account answer, without the grouping key.
    expect(answer.bills[0]!.debitAccount).toEqual({
      answer: "accepted-settlement",
      account: "a",
      sourceAccount: "smbc-bank:a",
      label: "Synthetic a",
      since: "2098-02-26",
      codes: [],
    });
    expect(answer.bills[0]!.amount).toEqual({ value: "100", unit: "JPY", status: "exact" });
  });
});

describe("covers", () => {
  test("yes when the exact balance is at least the exact bills; a later line counts the earlier ones", () => {
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("one", bill("2098-03-26", yen(600)), "a"),
        card("two", bill("2098-03-27", yen(500)), "a"),
      ],
      accounts: new Map([["entity:a", balance(yen(1000))]]),
    });
    expect(answer.byDebitAccount).toEqual([
      {
        account: "a",
        sourceAccount: "smbc-bank:a",
        label: "Synthetic a",
        debitDate: "2098-03-26",
        bills: 1,
        cardBills: { value: "600", unit: "JPY", status: "exact" },
        balance: {
          value: "1000",
          unit: "JPY",
          status: "exact",
          capturedAt: "2098-03-19T01:00:00.000Z",
        },
        covers: "yes",
        reasons: [],
        notes: ["other_debits_not_modelled"],
      },
      {
        account: "a",
        sourceAccount: "smbc-bank:a",
        label: "Synthetic a",
        debitDate: "2098-03-27",
        bills: 2,
        cardBills: { value: "1100", unit: "JPY", status: "exact" },
        balance: {
          value: "1000",
          unit: "JPY",
          status: "exact",
          capturedAt: "2098-03-19T01:00:00.000Z",
        },
        covers: "no",
        reasons: [],
        notes: ["other_debits_not_modelled"],
      },
    ]);
  });

  test("an equal balance covers; a smaller one does not", () => {
    const run = (value: number) =>
      upcomingCardBills({
        date: DATE,
        cards: [card("one", bill("2098-03-26", yen(600)), "a")],
        accounts: new Map([["entity:a", balance(yen(value))]]),
      }).byDebitAccount[0]!.covers;
    expect(run(600)).toBe("yes");
    expect(run(599)).toBe("no");
  });

  test("a refund statement is not a bill: it never offsets another card's bill to the account", () => {
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("refund", bill("2098-03-26", yen(-5000)), "a"),
        card("charge", bill("2098-03-26", yen(30000)), "a"),
      ],
      accounts: new Map([["entity:a", balance(yen(26000))]]),
    });
    // The bank debits 30,000; summing the refund in would read 25,000 and `yes`.
    expect(answer.bills.map((item) => item.card.sourceAccount)).toEqual(["vpass:charge"]);
    expect(answer.byDebitAccount).toHaveLength(1);
    expect(answer.byDebitAccount[0]).toMatchObject({
      bills: 1,
      cardBills: { value: "30000", unit: "JPY", status: "exact" },
      covers: "no",
      reasons: [],
    });
    expect(answer.notListed).toEqual([
      {
        card: "vpass:refund",
        source: "vpass",
        reason: "statement_total_refund_or_zero",
        last: { period: "2098-03", debitDate: "2098-03-26" },
      },
    ]);
  });

  test("a zero total is not a bill; a positive total still is", () => {
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("zero", bill("2098-03-26", yen(0)), "a"),
        card("charge", bill("2098-03-27", yen(700)), "a"),
      ],
      accounts: new Map([["entity:a", balance(yen(1000))]]),
    });
    expect(answer.bills.map((item) => [item.card.sourceAccount, item.amount])).toEqual([
      ["vpass:charge", { value: "700", unit: "JPY", status: "exact" }],
    ]);
    // No line for the zero statement's due date: only the bill's own.
    expect(
      answer.byDebitAccount.map((line) => [
        line.debitDate,
        line.bills,
        line.cardBills,
        line.covers,
      ]),
    ).toEqual([["2098-03-27", 1, { value: "700", unit: "JPY", status: "exact" }, "yes"]]);
    expect(answer.notListed).toEqual([
      {
        card: "vpass:zero",
        source: "vpass",
        reason: "statement_total_refund_or_zero",
        last: { period: "2098-03", debitDate: "2098-03-26" },
      },
    ]);
  });

  test("a refund leaves, but a total that is not exact stays a bill, its sign unknown", () => {
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("refund", bill("2098-03-26", yen(-100)), "a"),
        card(
          "unread",
          bill("2098-03-26", absentQuantity("JPY", "unparsed", "stored:unparsed")),
          "a",
        ),
      ],
      accounts: new Map([["entity:a", balance(yen(1_000_000))]]),
    });
    expect(answer.notListed.map((item) => [item.card, item.reason])).toEqual([
      ["vpass:refund", "statement_total_refund_or_zero"],
    ]);
    expect(answer.bills.map((item) => [item.card.sourceAccount, item.amount])).toEqual([
      ["vpass:unread", { unit: "JPY", status: "unparsed", reason: "stored:unparsed" }],
    ]);
    expect(answer.byDebitAccount).toEqual([
      expect.objectContaining({
        bills: 1,
        cardBills: { unit: "JPY", status: "missing", reason: "bill_not_exact" },
        covers: "unknown",
        reasons: ["bill_not_exact"],
      }),
    ]);
  });

  test("a refund with no known debit account makes no line unknown; an undated refund still does", () => {
    const run = (refundDate: string | null) =>
      upcomingCardBills({
        date: DATE,
        cards: [
          card("refund", bill(refundDate, yen(-5000)), null),
          card("charge", bill("2098-03-27", yen(700)), "a"),
        ],
        accounts: new Map([["entity:a", balance(yen(1000))]]),
      });
    // Due before the bill: nothing is debited for it, so it is no
    // `cards_with_unknown_account` bill and has no line of its own.
    const dated = run("2098-03-26");
    expect(dated.notListed.map((item) => [item.card, item.reason])).toEqual([
      ["vpass:refund", "statement_total_refund_or_zero"],
    ]);
    expect(dated.byDebitAccount.map((line) => [line.account, line.covers, line.reasons])).toEqual([
      ["a", "yes", []],
    ]);
    // No readable due date: its sign is not read before the date is, so it
    // stays `payment_date_not_published` and keeps the line unknown.
    const undated = run(null);
    expect(undated.notListed.map((item) => [item.card, item.reason])).toEqual([
      ["vpass:refund", "payment_date_not_published"],
    ]);
    expect(undated.byDebitAccount.map((line) => [line.account, line.covers, line.reasons])).toEqual(
      [["a", "unknown", ["cards_with_unknown_due_date"]]],
    );
  });

  test("a bill that is not exact makes the line's sum not exact and covers unknown", () => {
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("exact", bill("2098-03-26", yen(100)), "a"),
        card(
          "unread",
          bill("2098-03-26", absentQuantity("JPY", "unparsed", "stored:unparsed")),
          "a",
        ),
      ],
      accounts: new Map([["entity:a", balance(yen(1_000_000))]]),
    });
    expect(answer.bills.map((item) => item.amount)).toEqual([
      { value: "100", unit: "JPY", status: "exact" },
      { unit: "JPY", status: "unparsed", reason: "stored:unparsed" },
    ]);
    expect(answer.byDebitAccount[0]).toMatchObject({
      bills: 2,
      cardBills: { unit: "JPY", status: "missing", reason: "bill_not_exact" },
      covers: "unknown",
      reasons: ["bill_not_exact"],
    });
  });

  test("bills in two units make the line's sum unit_mismatch, not bill_not_exact", () => {
    const usd = (value: number): Quantity =>
      exactQuantity("USD", integerDecimal(value), "decimal-v1");
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("yen", bill("2098-03-26", yen(100)), "a"),
        card("dollar", bill("2098-03-27", usd(5)), "a"),
      ],
      accounts: new Map([["entity:a", balance(yen(1_000_000))]]),
    });
    // The first line counts the yen bill alone; the second counts both.
    expect(
      answer.byDebitAccount.map((line) => [
        line.debitDate,
        line.cardBills,
        line.covers,
        line.reasons,
      ]),
    ).toEqual([
      ["2098-03-26", { value: "100", unit: "JPY", status: "exact" }, "yes", []],
      [
        "2098-03-27",
        { unit: "JPY", status: "missing", reason: "unit_mismatch" },
        "unknown",
        ["unit_mismatch"],
      ],
    ]);
    // Two units and a bill that is not exact: each reason that holds is named.
    const both = upcomingCardBills({
      date: DATE,
      cards: [
        // Bills are ordered by card: the yen bill is the line's first.
        card("a-yen", bill("2098-03-26", yen(100)), "a"),
        card("b-dollar", bill("2098-03-26", usd(5)), "a"),
        card(
          "c-unread",
          bill("2098-03-26", absentQuantity("JPY", "unparsed", "stored:unparsed")),
          "a",
        ),
      ],
      accounts: new Map([["entity:a", balance(yen(1_000_000))]]),
    });
    expect(both.byDebitAccount[0]).toMatchObject({
      bills: 3,
      cardBills: { unit: "JPY", status: "missing", reason: "unit_mismatch" },
      covers: "unknown",
      reasons: ["unit_mismatch", "bill_not_exact"],
    });
  });

  test("a balance that is not exact, or none reported, is unknown", () => {
    for (const value of [
      absentQuantity("JPY", "missing", "balance_not_reported"),
      absentQuantity("JPY", "conflict", "balances_disagree"),
    ]) {
      const line = upcomingCardBills({
        date: DATE,
        cards: [card("one", bill("2098-03-26", yen(100)), "a")],
        accounts: new Map([["entity:a", balance(value, null)]]),
      }).byDebitAccount[0]!;
      expect(line.covers).toBe("unknown");
      expect(line.reasons).toEqual(["balance_not_exact"]);
      expect(line.balance).toEqual({ ...compactQuantity(value), capturedAt: null });
    }
  });

  test("a balance captured on or before the previous debit from the account is unknown", () => {
    const run = (capturedAt: string) =>
      upcomingCardBills({
        date: DATE,
        cards: [card("one", bill("2098-03-26", yen(100)), "a")],
        accounts: new Map([["entity:a", balance(yen(1000), capturedAt, "2098-03-10")]]),
      }).byDebitAccount[0]!;
    // 2098-03-10 in Tokyo, the debit's own day: the debit may come after it.
    expect(run("2098-03-10T01:00:00.000Z")).toMatchObject({
      covers: "unknown",
      reasons: ["balance_before_previous_debit"],
    });
    // 00:30 on 3/11 in Tokyo is still 3/10 in UTC: the next day, after the debit.
    expect(run("2098-03-10T15:30:00.000Z")).toMatchObject({ covers: "yes", reasons: [] });
    // A capture time with no capture date cannot be placed against the
    // debit: the balance is not exact, never compared as if it came after it.
    for (const at of ["2098-02-30T01:00:00.000Z", "2098-03-10T24:00:00.000Z", "2098-03-10"])
      expect(run(at)).toMatchObject({
        balance: { value: "1000", status: "exact", capturedAt: at },
        covers: "unknown",
        reasons: ["balance_not_exact"],
      });
  });

  test("an exact balance with no capture time is not exact, never compared", () => {
    const line = upcomingCardBills({
      date: DATE,
      cards: [card("one", bill("2098-03-26", yen(100)), "a")],
      accounts: new Map([["entity:a", balance(yen(1000), null, "2098-03-10")]]),
    }).byDebitAccount[0]!;
    expect(line).toMatchObject({
      balance: { value: "1000", status: "exact", capturedAt: null },
      covers: "unknown",
      reasons: ["balance_not_exact"],
    });
  });

  test("each line compares the account's balance in its own unit", () => {
    const usd = (value: number): Quantity =>
      exactQuantity("USD", integerDecimal(value), "decimal-v1");
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("yen", bill("2098-03-27", yen(100)), "a"),
        card("dollar", bill("2098-03-26", usd(5)), "a"),
      ],
      accounts: new Map([
        [
          "entity:a",
          {
            balances: new Map([
              ["JPY", { balance: yen(50), capturedAt: "2098-03-19T01:00:00.000Z" }],
              [
                "USD",
                {
                  balance: usd(8),
                  capturedAt: "2098-03-18T01:00:00.000Z",
                },
              ],
            ]),
            previousDebit: "2098-02-26",
          },
        ],
      ]),
    });
    // The dollar line compares the dollar balance with its own capture time;
    // the later line counts both units and is unit_mismatch, its first bill
    // (the dollar one) choosing the balance shown.
    expect(
      answer.byDebitAccount.map((line) => [
        line.debitDate,
        line.balance,
        line.covers,
        line.reasons,
      ]),
    ).toEqual([
      [
        "2098-03-26",
        { value: "8", unit: "USD", status: "exact", capturedAt: "2098-03-18T01:00:00.000Z" },
        "yes",
        [],
      ],
      [
        "2098-03-27",
        { value: "8", unit: "USD", status: "exact", capturedAt: "2098-03-18T01:00:00.000Z" },
        "unknown",
        ["unit_mismatch"],
      ],
    ]);
    // A yen-only line compares the yen balance even though a dollar card
    // is debited from the same account.
    const yenFirst = upcomingCardBills({
      date: DATE,
      cards: [
        card("yen", bill("2098-03-26", yen(100)), "a"),
        card("dollar", bill("2098-03-27", usd(5)), "a"),
      ],
      accounts: new Map([
        [
          "entity:a",
          {
            balances: new Map([
              ["JPY", { balance: yen(50), capturedAt: "2098-03-19T01:00:00.000Z" }],
              ["USD", { balance: usd(8), capturedAt: "2098-03-18T01:00:00.000Z" }],
            ]),
            previousDebit: "2098-02-26",
          },
        ],
      ]),
    });
    expect(yenFirst.byDebitAccount[0]).toMatchObject({
      debitDate: "2098-03-26",
      balance: { value: "50", unit: "JPY" },
      covers: "no",
      reasons: [],
    });
  });

  test("a balance captured on a counted bill's own due date may already show it (INV06)", () => {
    // Asked on the bill's due date: a capture that day may come after the
    // bank took the 100, so comparing 50 with the 100 would count it twice.
    const run = (capturedAt: string) =>
      upcomingCardBills({
        date: DATE,
        cards: [
          card("today", bill(DATE, yen(100)), "a"),
          card("later", bill("2098-03-26", yen(100)), "a"),
        ],
        accounts: new Map([["entity:a", balance(yen(50), capturedAt, null)]]),
      }).byDebitAccount.map((line) => [line.debitDate, line.covers, line.reasons]);
    // 08:00 on 3/20 in Tokyo: the bill's own day, on both of the account's lines.
    expect(run("2098-03-19T23:00:00.000Z")).toEqual([
      [DATE, "unknown", ["balance_before_previous_debit"]],
      ["2098-03-26", "unknown", ["balance_before_previous_debit"]],
    ]);
    // 23:00 on 3/19 in Tokyo: before the bill's day, so it is compared.
    expect(run("2098-03-19T14:00:00.000Z")).toEqual([
      [DATE, "no", []],
      ["2098-03-26", "no", []],
    ]);
    // The Tokyo day starts at 15:00 UTC: 00:30 on 3/20 is the bill's day,
    // the last instant of 3/19 is not.
    expect(run("2098-03-19T15:30:00.000Z")).toEqual(run("2098-03-19T23:00:00.000Z"));
    expect(run("2098-03-19T14:59:59.999Z")).toEqual(run("2098-03-19T14:00:00.000Z"));
  });

  test("bills with no known debit account have their own line and make earlier-or-equal lines unknown", () => {
    const answer = upcomingCardBills({
      date: DATE,
      cards: [
        card("known-early", bill("2098-03-25", yen(100)), "a"),
        card("known-late", bill("2098-03-28", yen(100)), "b"),
        card("unknown", bill("2098-03-27", yen(300)), null),
      ],
      accounts: new Map([
        ["entity:a", balance(yen(1000))],
        ["entity:b", balance(yen(1000))],
      ]),
    });
    expect(
      answer.byDebitAccount.map((line) => [
        line.account,
        line.debitDate,
        line.covers,
        line.reasons,
      ]),
    ).toEqual([
      ["a", "2098-03-25", "yes", []],
      [null, "2098-03-27", "unknown", ["debit_account_unknown"]],
      // The unknown card's bill is due before this one and might come from it.
      ["b", "2098-03-28", "unknown", ["cards_with_unknown_account"]],
    ]);
    const unknown = answer.byDebitAccount[1]!;
    expect(unknown.balance).toBeNull();
    expect(unknown.cardBills).toEqual({ value: "300", unit: "JPY", status: "exact" });
  });

  test("a statement with no readable due date makes its account's lines unknown, unless a settlement pays it", () => {
    const run = (key: string | null, settled: string[] = []) =>
      upcomingCardBills({
        date: DATE,
        cards: [
          card("one", bill("2098-03-26", yen(100)), "a"),
          card("two", bill("2098-03-27", yen(100)), "b"),
          card("undated", bill(null, yen(5000)), key, settled),
        ],
        accounts: new Map([
          ["entity:a", balance(yen(1000))],
          ["entity:b", balance(yen(1000))],
        ]),
      }).byDebitAccount.map((line) => [line.account, line.covers, line.reasons]);
    // Debited from a: it might come before either of a's bills.
    expect(run("a")).toEqual([
      ["a", "unknown", ["cards_with_unknown_due_date"]],
      ["b", "yes", []],
    ]);
    // Debited from an unknown account: it might come from any.
    expect(run(null)).toEqual([
      ["a", "unknown", ["cards_with_unknown_due_date"]],
      ["b", "unknown", ["cards_with_unknown_due_date"]],
    ]);
    // An accepted settlement pays it: nothing is left to debit.
    expect(run("a", ["2098-03"])).toEqual([
      ["a", "yes", []],
      ["b", "yes", []],
    ]);
  });

  test("reasons follow the closed list's order", () => {
    const line = upcomingCardBills({
      date: DATE,
      cards: [
        card("undated", bill(null, yen(1)), null),
        card("unknown", bill("2098-03-25", yen(1)), null),
        card("one", bill("2098-03-26", absentQuantity("JPY", "missing", "stored:missing")), "a"),
      ],
      accounts: new Map([
        [
          "entity:a",
          balance(absentQuantity("JPY", "missing", "x"), "2098-03-01T00:00:00.000Z", "2098-03-05"),
        ],
      ]),
    }).byDebitAccount[1]!;
    expect(line.reasons).toEqual([
      "bill_not_exact",
      "balance_not_exact",
      "balance_before_previous_debit",
      "cards_with_unknown_account",
      "cards_with_unknown_due_date",
    ]);
    expect(COVERS_UNKNOWN_REASONS.filter((reason) => line.reasons.includes(reason))).toEqual(
      line.reasons,
    );
  });
});

// 2026-12-24 amendment: the aggregator's total for the whole bank, beside a
// line only its balance keeps unknown.
describe("the institution's total", () => {
  const STALE = "2098-02-26T10:00:00.000Z";
  const total = (
    value: Quantity,
    providerFetchedAt = "2098-03-18T07:44:00.000Z",
    productMissing = false,
  ): UpcomingInstitutionTotal => ({
    source: "moneyforward-me",
    total: value,
    providerFetchedAt,
    productMissing,
  });
  const line = (
    institutionTotal: UpcomingInstitutionTotal | undefined,
    over: Partial<UpcomingAccountInput> = {},
    cards = [card("one", bill("2098-03-26", yen(600)), "a")],
  ) =>
    upcomingCardBills({
      date: DATE,
      cards,
      accounts: new Map([
        [
          "entity:a",
          {
            ...balance(yen(900), STALE),
            ...(institutionTotal === undefined ? {} : { institutionTotal }),
            ...over,
          },
        ],
      ]),
    }).byDebitAccount[0]!;

  test("stands beside covers and never decides it", () => {
    const without = line(undefined);
    expect(without).toMatchObject({
      covers: "unknown",
      reasons: ["balance_before_previous_debit"],
    });
    expect(wantsInstitutionTotal(without)).toBe(true);
    expect(without).not.toHaveProperty("institutionTotal");
    for (const [value, atLeastBills] of [
      [600, true],
      [599, false],
      [0, false],
    ] as const) {
      const { institutionTotal, ...rest } = line(total(yen(value)));
      expect(institutionTotal).toEqual({
        source: "moneyforward-me",
        value: String(value),
        unit: "JPY",
        status: "exact",
        providerFetchedAt: "2098-03-18T07:44:00.000Z",
        atLeastBills,
      });
      expect(rest).toEqual(without);
    }
  });

  test("a product with no amount leaves the total bounding nothing", () => {
    for (const value of [1, 9_999])
      expect(line(total(yen(value), undefined, true)).institutionTotal).toMatchObject({
        value: String(value),
        atLeastBills: null,
      });
  });

  test("is not shown when the balance answers, or when the bills are not known", () => {
    const shown = (item: ReturnType<typeof line>) => [item.covers, item.institutionTotal];
    // The bank's own balance is new enough: it answers alone.
    expect(shown(line(total(yen(1)), balance(yen(900))))).toEqual(["yes", undefined]);
    // No reported balance at all is a balance reason: the total stands.
    expect(
      line(total(yen(700)), balance(absentQuantity("JPY", "missing", "balance_not_reported"), null))
        .institutionTotal,
    ).toMatchObject({ atLeastBills: true });
    // An unread bill, or a card that may be debited too: nothing to compare with.
    const open = [
      card("one", bill("2098-03-26", yen(600)), "a"),
      card("undated", bill(null, yen(1)), null),
    ];
    expect(line(total(yen(700)), {}, open).institutionTotal).toBeUndefined();
    const unread = [
      card("one", bill("2098-03-26", absentQuantity("JPY", "unparsed", "stored:unparsed")), "a"),
    ];
    expect(line(total(yen(700)), {}, unread).institutionTotal).toBeUndefined();
    // Bills in another unit are not compared with yen.
    const dollars = exactQuantity("USD", integerDecimal(5), "decimal-v1");
    expect(
      line(total(yen(700)), balance(dollars, STALE), [
        card("one", bill("2098-03-26", dollars), "a"),
      ]).institutionTotal,
    ).toBeUndefined();
  });

  test("passes the balance's own time test, in Tokyo dates", () => {
    const at = (providerFetchedAt: string, cards?: UpcomingCardInput[]) =>
      line(total(yen(700), providerFetchedAt), {}, cards).institutionTotal !== undefined;
    // The previous card debit is 02-26: that day in Tokyo is refused, the next is not.
    expect(at("2098-02-26T14:59:00.000Z")).toBe(false);
    expect(at("2098-02-26T15:00:00.000Z")).toBe(true);
    // Not after the date asked (03-20).
    expect(at("2098-03-20T14:59:00.000Z")).toBe(true);
    expect(at("2098-03-20T15:00:00.000Z")).toBe(false);
    // A bill due on the date: a fetch that day may already show its debit.
    const today = [card("one", bill(DATE, yen(600)), "a")];
    expect(at("2098-03-19T14:59:00.000Z", today)).toBe(true);
    expect(at("2098-03-19T15:00:00.000Z", today)).toBe(false);
    expect(at("not a time")).toBe(false);
    // A later line counts the bill due today too, so that day is refused on it
    // as well: the total may already show the first debit (INV06).
    const both = [...today, card("two", bill("2098-03-26", yen(100)), "a")];
    const shown = (providerFetchedAt: string) =>
      upcomingCardBills({
        date: DATE,
        cards: both,
        accounts: new Map([
          [
            "entity:a",
            {
              ...balance(yen(900), STALE),
              institutionTotal: total(yen(700), providerFetchedAt),
            },
          ],
        ]),
      }).byDebitAccount.map((item) => [item.debitDate, item.institutionTotal !== undefined]);
    expect(shown("2098-03-19T15:00:00.000Z")).toEqual([
      [DATE, false],
      ["2098-03-26", false],
    ]);
    expect(shown("2098-03-19T14:59:00.000Z")).toEqual([
      [DATE, true],
      ["2098-03-26", true],
    ]);
  });

  test("a total that is not exact yen of zero or more is not shown", () => {
    for (const value of [
      absentQuantity("JPY", "unparsed", "stored:unparsed"),
      exactQuantity("USD", integerDecimal(700), "decimal-v1"),
      yen(-1),
    ])
      expect(line(total(value)).institutionTotal).toBeUndefined();
  });

  test("each line of an account is compared with its own bills", () => {
    const lines = upcomingCardBills({
      date: DATE,
      cards: [
        card("one", bill("2098-03-26", yen(600)), "a"),
        card("two", bill("2098-03-27", yen(500)), "a"),
      ],
      accounts: new Map([
        ["entity:a", { ...balance(yen(900), STALE), institutionTotal: total(yen(1000)) }],
      ]),
    }).byDebitAccount;
    expect(lines.map((item) => item.institutionTotal?.atLeastBills)).toEqual([true, false]);
  });
});
