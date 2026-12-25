// The known net (ADR 0019, amendment of 2026-12-24): only the yen deposits
// that can be added, minus the bills still to be debited; everything else is
// named by its reason and never read as zero. Every value is synthetic.
import { describe, expect, test } from "bun:test";
import { knownNet } from "../src/known-net.ts";
import type { ReportedState } from "../src/reported-state.ts";
import {
  absentQuantity,
  decimalLiteral,
  decimalToString,
  exactQuantity,
  type Quantity,
} from "../src/values.ts";

type Input = Parameters<typeof knownNet>[0];
type Account = ReportedState["accounts"][number];
type Payable = ReportedState["payables"][number];

let id = 0;
const jpy = (text: string, unit = "JPY") => exactQuantity(unit, decimalLiteral(text));
const amountOf = (quantity: Quantity) =>
  quantity.value.status === "exact"
    ? decimalToString(quantity.value.value)
    : quantity.value.reasonCode;

function account(
  sourceId: string,
  accountId: string | null,
  amount: Quantity | null,
  options: {
    captured?: string;
    freshness?: Account["snapshots"][number]["freshness"];
    metricId?: string;
    measurementKind?: Account["balances"][number]["metric"]["measurementKind"];
    status?: Account["identityStatus"];
    positions?: number;
  } = {},
): Account {
  const ref = `artifact:${++id}`;
  const captured = options.captured ?? "2098-01-10";
  return {
    sourceId,
    sourceAccount: `${sourceId}:${accountId}`,
    accountId,
    identityStatus: options.status ?? "provider-local",
    snapshots: [
      {
        ref,
        sourceId,
        parserName: "synthetic",
        dataset: "synthetic",
        capturedAt: `${captured}T01:00:00.000Z`,
        captureDate: captured,
        ageDays: 0,
        freshness: options.freshness ?? "same-day",
      },
    ],
    positions: Array.from({ length: options.positions ?? 0 }) as Account["positions"],
    balances:
      amount === null
        ? []
        : [
            {
              ref: `balance:${id}`,
              snapshotRef: ref,
              amount,
              metric: {
                metricId: options.metricId ?? "deposit.balance",
                measurementKind: options.measurementKind ?? "stock",
              },
            } as Account["balances"][number],
          ],
  };
}

function bill(amount: Quantity, changed: Partial<Payable> = {}): Payable {
  const ref = `balance:${1_000 + ++id}`;
  return {
    ref,
    sourceId: "vpass",
    sourceAccount: "vpass:card",
    accountId: "card",
    identityStatus: "identified",
    period: "2098-02",
    capturedAt: "2098-01-10T01:00:00.000Z",
    paymentDate: "2098-01-26",
    amount,
    status: "due_after_date",
    settlement: null,
    ...changed,
  };
}

const net = (changed: Partial<Input>) =>
  knownNet({
    date: "2098-01-10",
    coverage: { scheduledPayments: "listed" },
    filters: { source: null, account: null },
    accounts: [],
    payables: [],
    scheduledPayments: [],
    ...changed,
  });
const threeBanks = () => [
  account("sbi-shinsei-bank", "a", jpy("1000.10")),
  account("smbc-bank", "b", jpy("200")),
  account("mizuho-bank", "c", jpy("30")),
];

describe("known net", () => {
  test("adds the banks' yen deposits and subtracts the bills due after the date, exactly", () => {
    const result = net({
      accounts: threeBanks(),
      payables: [bill(jpy("500.05")), bill(jpy("20"), { accountId: "other" })],
    });
    expect(result.reasonCode).toBeNull();
    expect([result.depositsTotal, result.billsTotal, result.net].map(amountOf)).toEqual([
      "1230.1",
      "520.05",
      "710.05",
    ]);
    expect([result.deposits.length, result.bills.length]).toEqual([3, 2]);
    expect(result.notCounted).toEqual([]);
  });

  test("one account read twice is counted once, at its newest reading", () => {
    const [shinsei, ...others] = threeBanks();
    const older = account("sbi-shinsei-bank", "a", jpy("9"), { captured: "2098-01-09" });
    const again = account("sbi-shinsei-bank", "a", jpy("1000.10"));
    expect(amountOf(net({ accounts: [older, shinsei!, again, ...others] }).net)).toBe("1230.1");
    // Read together with another value: neither is chosen.
    const other = account("sbi-shinsei-bank", "a", jpy("1000"));
    const disagree = net({ accounts: [shinsei!, other, ...others] });
    expect(amountOf(disagree.net)).toBe("230");
    expect(disagree.notCounted).toEqual([
      { kind: "deposit", sourceId: "sbi-shinsei-bank", reasonCode: "readings_disagree", count: 1 },
    ]);
  });

  test("what cannot be added is named by its reason, never zero", () => {
    const result = net({
      accounts: [
        account("sbi-shinsei-bank", "a", jpy("1000")),
        account("sbi-shinsei-bank", "a", jpy("5", "USD")),
        account("sbi-shinsei-bank", null, jpy("7")),
        account("sbi-shinsei-bank", "d", jpy("8"), { status: "aggregate" }),
        account("sbi-shinsei-bank", "e", absentQuantity("JPY", "unparsed", "stored:unparsed")),
        account("smbc-bank", "b", jpy("200"), { freshness: "stale", captured: "2098-01-01" }),
        account("sony-bank", "f", jpy("9")),
        account("sbi-securities", "g", jpy("9"), { metricId: "buying-power", positions: 3 }),
        account("mufg-card", "h", jpy("9"), { metricId: "bill", measurementKind: "obligation" }),
      ],
    });
    expect(amountOf(result.net)).toBe("1000");
    expect(
      result.notCounted.map((e) => `${e.kind} ${e.sourceId} ${e.reasonCode} ${e.count}`),
    ).toEqual([
      "balance sbi-securities not_addable 1",
      "balance sony-bank not_addable 1",
      "bill mufg-card obligation_not_compared 1",
      "deposit mizuho-bank not_reported 1",
      "deposit sbi-shinsei-bank account_unresolved 2",
      "deposit sbi-shinsei-bank amount_not_exact 1",
      "deposit sbi-shinsei-bank other_currency 1",
      "deposit smbc-bank capture_stale 1",
      "position sbi-securities not_valued 3",
    ]);
  });

  test("a bill is subtracted only while its debit is still to come, and once", () => {
    const debited = (debitDate: string): Partial<Payable> => ({
      status: "settled_on_or_before_date",
      settlement: { proposalId: "p", reviewStatus: "accepted", debitDate },
    });
    const result = net({
      accounts: [
        ...threeBanks(),
        account("mizuho-bank", "c2", jpy("0"), { captured: "2098-01-08" }),
      ],
      payables: [
        // Paid before every reading: in the balances already, so not named.
        bill(jpy("1"), { period: "1", ...debited("2098-01-07") }),
        // Paid on the day of the oldest reading: it may not show it.
        bill(jpy("2"), { period: "2", ...debited("2098-01-08") }),
        bill(jpy("3"), { period: "3", status: "due_unsettled", paymentDate: "2098-01-09" }),
        bill(jpy("4"), { period: "4", status: "payment_date_unknown", paymentDate: null }),
        bill(jpy("5"), { period: "5", accountId: null }),
        bill(jpy("6"), { period: "6" }),
        bill(jpy("6.5"), { period: "6" }),
        bill(jpy("7", "USD"), { period: "7" }),
        bill(absentQuantity("JPY", "missing", "absent"), { period: "8" }),
        // The other reading of its month is due already: the balance may show it.
        bill(jpy("90"), { period: "13", status: "due_unsettled", paymentDate: "2098-01-10" }),
        bill(jpy("90"), { period: "13" }),
        // An account made for one unbound capture: the same bill may be listed under its card.
        bill(jpy("9"), { period: "9", accountId: "loose", identityStatus: "unresolved" }),
        // Whether the bank pays a refund or the next bill carries it is not known.
        bill(jpy("-5000"), { period: "10" }),
        // The debit was accepted for a day after the date: still to come.
        bill(jpy("20"), {
          period: "11",
          status: "due_unsettled",
          paymentDate: "2098-01-09",
          settlement: { proposalId: "p", reviewStatus: "accepted", debitDate: "2098-01-11" },
        }),
        // One month read twice alike is one bill.
        bill(jpy("80"), { period: "12" }),
        bill(jpy("80"), { period: "12" }),
      ],
      scheduledPayments: [
        { sourceId: "myjcb", payments: [{}, {}] } as unknown as Input["scheduledPayments"][number],
      ],
    });
    expect(amountOf(result.billsTotal)).toBe("100");
    expect(amountOf(result.net)).toBe("1130.1");
    expect(
      result.notCounted.map((e) => `${e.kind} ${e.sourceId} ${e.reasonCode} ${e.count}`),
    ).toEqual([
      "bill vpass account_unresolved 2",
      "bill vpass amount_not_exact 1",
      "bill vpass bill_listed_twice 3",
      "bill vpass debit_after_reading 1",
      "bill vpass debit_unconfirmed 2",
      "bill vpass due_date_unknown 1",
      "bill vpass other_currency 1",
      "bill vpass refund_total 1",
      "scheduled myjcb meaning_unconfirmed 2",
    ]);
  });

  test("without an addable deposit, or for part of the store, there is no figure", () => {
    const bills = [bill(jpy("100"))];
    const none = net({ payables: bills });
    expect(none.reasonCode).toBe("no_deposit_added");
    expect([none.depositsTotal, none.net].map(amountOf)).toEqual([
      "no_deposit_added",
      "no_deposit_added",
    ]);
    expect(amountOf(none.billsTotal)).toBe("100");
    const filtered = net({
      filters: { source: "smbc-bank", account: null },
      accounts: threeBanks(),
      payables: bills,
    });
    const accounts = net({
      coverage: { scheduledPayments: "not_listed_account_filter" },
      accounts: threeBanks(),
    });
    expect(accounts.reasonCode).toBe("filtered");
    expect([
      filtered.reasonCode,
      amountOf(filtered.net),
      filtered.deposits,
      filtered.bills,
    ]).toEqual(["filtered", "filtered", [], []]);
  });
});
