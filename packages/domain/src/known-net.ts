// 把握できている範囲の差引 (docs/reported-state.md, Known net; ADR 0019,
// amendment of 2026-12-24): of one reported state, the yen deposits that can be
// added without counting money twice, minus the card bills still to be debited.
//
// It is not a net worth and never says so: what is left out is listed by a
// closed reason beside it, never treated as zero (INV05). Pure, and a function
// of the answer's own rows, so the wire contract computes it again and refuses
// an answer whose figure does not follow from what it lists.
import type { ReportedState } from "./reported-state.ts";
import {
  absentQuantity,
  exactQuantity,
  subtractDecimals,
  sumDecimals,
  type ExactDecimal,
  type Quantity,
} from "./values.ts";

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const KNOWN_NET_POLICY = "known-net-jpy-v1";
const KNOWN_NET_UNIT = "JPY";

/**
 * Shared with the balance projection: another bank here is another
 * `KNOWN_NET_POLICY`. The banks whose own `deposit.balance` readings are disjoint from each
 * other's (ADR 0093). An unknown source stays outside.
 */
export const DEPOSIT_INSTITUTIONS: ReadonlyMap<string, string> = new Map([
  ["sbi-shinsei-bank", "sbi-shinsei"],
  ["smbc-bank", "smbc"],
  ["mizuho-bank", "mizuho"],
]);

export const KNOWN_NET_KINDS = ["deposit", "balance", "position", "bill", "scheduled"] as const;
export type KnownNetKind = (typeof KNOWN_NET_KINDS)[number];
export const KNOWN_NET_REASONS = [
  /** A deposit whose newest capture is four or more days older than the date. */
  "capture_stale",
  /** One of the banks' deposits is in no complete capture before the cutoff. */
  "not_reported",
  /** The row's account is not resolved, or is an aggregate of several. */
  "account_unresolved",
  /** Readings of one account captured together state different values. */
  "readings_disagree",
  /** Listed bills of one card and month state different due dates or amounts. */
  "bill_listed_twice",
  /** A statement total below zero: whether the bank pays it or the next bill carries it is not known. */
  "refund_total",
  /** An amount a card company shows as owed, not compared with the listed bills. */
  "obligation_not_compared",
  /** The provider's value is absent or unreadable. */
  "amount_not_exact",
  /** Another currency: nothing is converted. */
  "other_currency",
  /** No rule says this balance can be added to the banks' deposits. */
  "not_addable",
  /** A holding: no rule values it here. */
  "not_valued",
  /** Due on or before the date, and no debit is confirmed. */
  "debit_unconfirmed",
  /** Debited on or after the day a counted deposit was read: its balance may not show it. */
  "debit_after_reading",
  "due_date_unknown",
  /** A skip payment: whether a later bill carries it is not known. */
  "meaning_unconfirmed",
] as const;
export type KnownNetReason = (typeof KNOWN_NET_REASONS)[number];

export interface KnownNetDeposit {
  ref: string;
  sourceId: string;
  sourceAccount: string;
  accountId: string;
  capturedAt: string;
  amount: Quantity;
}
export interface KnownNetBill {
  ref: string;
  sourceId: string;
  sourceAccount: string;
  accountId: string;
  paymentDate: string;
  amount: Quantity;
}
export interface KnownNet {
  policy: typeof KNOWN_NET_POLICY;
  /** Why no figure is given; null when it is. */
  reasonCode: null | "filtered" | "no_deposit_added";
  depositsTotal: Quantity;
  billsTotal: Quantity;
  /** `depositsTotal` minus `billsTotal`. */
  net: Quantity;
  deposits: KnownNetDeposit[];
  bills: KnownNetBill[];
  /** What the answer lists and the figure leaves out, by source and reason. */
  notCounted: {
    kind: KnownNetKind;
    sourceId: string;
    reasonCode: KnownNetReason;
    count: number;
  }[];
}

type Input = Pick<
  ReportedState,
  "date" | "filters" | "accounts" | "payables" | "scheduledPayments"
> & { coverage: Pick<ReportedState["coverage"], "scheduledPayments"> };
type Account = ReportedState["accounts"][number];
type Balance = Account["balances"][number];

export function knownNet(state: Input): KnownNet {
  const left = new Map<string, KnownNet["notCounted"][number]>();
  const leave = (
    kind: KnownNetKind,
    sourceId: string,
    reasonCode: KnownNetReason,
    count: number,
  ) => {
    if (count === 0) return;
    const key = JSON.stringify([kind, sourceId, reasonCode]);
    const entry = left.get(key) ?? { kind, sourceId, reasonCode, count: 0 };
    left.set(key, { ...entry, count: entry.count + count });
  };
  const answer = (
    reasonCode: KnownNet["reasonCode"],
    deposits: KnownNetDeposit[],
    bills: KnownNetBill[],
  ): KnownNet => {
    const absent = (code: string) => absentQuantity(KNOWN_NET_UNIT, "missing", code);
    const [added, owed] = [total(deposits), total(bills)];
    return {
      policy: KNOWN_NET_POLICY,
      reasonCode,
      depositsTotal:
        reasonCode === null ? exactQuantity(KNOWN_NET_UNIT, added) : absent(reasonCode),
      billsTotal:
        reasonCode === "filtered" ? absent(reasonCode) : exactQuantity(KNOWN_NET_UNIT, owed),
      net:
        reasonCode === null
          ? exactQuantity(KNOWN_NET_UNIT, subtractDecimals(added, owed))
          : absent(reasonCode),
      deposits: deposits.sort((a, b) => byText(a.ref, b.ref)),
      bills: bills.sort((a, b) => byText(a.ref, b.ref)),
      notCounted: [...left.values()].sort(
        (a, b) =>
          byText(a.kind, b.kind) ||
          byText(a.sourceId, b.sourceId) ||
          byText(a.reasonCode, b.reasonCode),
      ),
    };
  };
  // Part of the store is not the owner's known deposits and bills. A read of
  // several accounts names no filter; its coverage says it is not the whole.
  if (
    state.filters.source !== null ||
    state.filters.account !== null ||
    state.coverage.scheduledPayments !== "listed"
  )
    return answer("filtered", [], []);

  const deposits = countedDeposits(state, leave);
  // The first day whose debits a counted balance may not show.
  const read = deposits.map((deposit) => deposit.captureDate).sort(byText)[0] ?? null;
  const bills = countedBills(state, read, leave);
  for (const capture of state.scheduledPayments)
    leave("scheduled", capture.sourceId, "meaning_unconfirmed", capture.payments.length);
  return answer(
    deposits.length === 0 ? "no_deposit_added" : null,
    deposits.map(({ captureDate: _day, ...deposit }) => deposit),
    bills,
  );
}

type Leave = (
  kind: KnownNetKind,
  sourceId: string,
  reasonCode: KnownNetReason,
  count: number,
) => void;

const total = (rows: readonly { amount: Quantity }[]): ExactDecimal =>
  sumDecimals(
    rows.flatMap(({ amount }) => (amount.value.status === "exact" ? [amount.value.value] : [])),
  );

/** One reading per account and currency: the newest, and only when those captured together agree. */
function countedDeposits(
  state: Input,
  leave: Leave,
): (KnownNetDeposit & { captureDate: string })[] {
  const byAccount = new Map<string, { account: Account; balance: Balance }[]>();
  for (const account of state.accounts) {
    leave("position", account.sourceId, "not_valued", account.positions.length);
    for (const balance of account.balances) {
      if (balance.metric.measurementKind === "obligation") {
        leave("bill", account.sourceId, "obligation_not_compared", 1);
        continue;
      }
      if (
        balance.metric.metricId !== "deposit.balance" ||
        !DEPOSIT_INSTITUTIONS.has(account.sourceId)
      ) {
        leave("balance", account.sourceId, "not_addable", 1);
        continue;
      }
      // An account two references name is one account (INV06), whatever the bank.
      const key = JSON.stringify([
        account.accountId ?? [account.sourceId, account.sourceAccount],
        balance.amount.unitRef,
      ]);
      byAccount.set(key, [...(byAccount.get(key) ?? []), { account, balance }]);
    }
  }
  const counted: (KnownNetDeposit & { captureDate: string })[] = [];
  for (const readings of byAccount.values()) {
    const captured = readings.map(({ account, balance }) => {
      const snapshot = account.snapshots.find((entry) => entry.ref === balance.snapshotRef);
      if (snapshot === undefined) throw new Error("known_net_snapshot_missing");
      return { account, balance, snapshot };
    });
    const newest = captured
      .map(({ snapshot }) => snapshot.capturedAt)
      .sort(byText)
      .at(-1);
    const latest = captured
      .filter(({ snapshot }) => snapshot.capturedAt === newest)
      .sort((a, b) => byText(a.balance.ref, b.balance.ref));
    const { account, balance, snapshot } = latest[0]!;
    const refusal: KnownNetReason | null =
      balance.amount.unitRef !== KNOWN_NET_UNIT
        ? "other_currency"
        : latest.some(
              (entry) =>
                entry.account.accountId === null ||
                entry.account.identityStatus === "aggregate" ||
                entry.account.identityStatus === "unresolved",
            )
          ? "account_unresolved"
          : new Set(latest.map((entry) => JSON.stringify(entry.balance.amount.value))).size > 1
            ? "readings_disagree"
            : balance.amount.value.status !== "exact"
              ? "amount_not_exact"
              : snapshot.freshness === "stale"
                ? "capture_stale"
                : null;
    if (refusal !== null || account.accountId === null) {
      leave("deposit", account.sourceId, refusal ?? "account_unresolved", 1);
      continue;
    }
    counted.push({
      ref: balance.ref,
      sourceId: account.sourceId,
      sourceAccount: account.sourceAccount,
      accountId: account.accountId,
      capturedAt: snapshot.capturedAt,
      captureDate: snapshot.captureDate,
      amount: balance.amount,
    });
  }
  const reported = new Set([...byAccount.values()].flat().map(({ account }) => account.sourceId));
  for (const sourceId of DEPOSIT_INSTITUTIONS.keys())
    if (!reported.has(sourceId)) leave("deposit", sourceId, "not_reported", 1);
  return counted;
}

/**
 * The bills that are still to be debited after the date: due after it, or due
 * and with an accepted debit after it (a due date on a holiday). A bill already
 * debited before every reading is in the balances and not named.
 */
function countedBills(state: Input, read: string | null, leave: Leave): KnownNetBill[] {
  // What the readings of one card's month state (INV06): when they differ,
  // whatever else is wrong with one of them, none is subtracted.
  const monthOf = (payable: Input["payables"][number]) =>
    JSON.stringify([payable.accountId, payable.period ?? payable.paymentDate]);
  const stated = new Map<string, Set<string>>();
  for (const payable of state.payables) {
    const values = stated.get(monthOf(payable)) ?? new Set<string>();
    values.add(JSON.stringify([payable.paymentDate, payable.amount]));
    stated.set(monthOf(payable), values);
  }
  const bills = new Map<string, KnownNetBill>();
  for (const payable of state.payables) {
    const { ref, sourceId, sourceAccount, accountId, paymentDate, amount } = payable;
    const accepted = payable.settlement?.reviewStatus === "accepted";
    const debited = accepted ? payable.settlement!.debitDate : null;
    if (payable.status === "settled_on_or_before_date") {
      if (read !== null && debited !== null && debited >= read)
        leave("bill", sourceId, "debit_after_reading", 1);
      continue;
    }
    const toCome =
      payable.status === "due_after_date" || (debited !== null && debited > state.date);
    const refusal: KnownNetReason | null =
      paymentDate === null || payable.status === "payment_date_unknown"
        ? "due_date_unknown"
        : !toCome
          ? "debit_unconfirmed"
          : amount.unitRef !== KNOWN_NET_UNIT
            ? "other_currency"
            : accountId === null || payable.identityStatus === "unresolved"
              ? "account_unresolved"
              : stated.get(monthOf(payable))!.size > 1
                ? "bill_listed_twice"
                : amount.value.status !== "exact"
                  ? "amount_not_exact"
                  : BigInt(amount.value.value.coefficient) < 0n
                    ? "refund_total"
                    : null;
    if (refusal !== null || accountId === null || paymentDate === null) {
      leave("bill", sourceId, refusal ?? "account_unresolved", 1);
      continue;
    }
    // Readings that agree are one bill: the first by ref.
    const known = bills.get(monthOf(payable));
    if (known === undefined || byText(ref, known.ref) < 0)
      bills.set(monthOf(payable), { ref, sourceId, sourceAccount, accountId, paymentDate, amount });
  }
  return [...bills.values()];
}
