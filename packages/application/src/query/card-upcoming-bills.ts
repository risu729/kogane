// Each card's next bill, the account it is debited from and whether that
// account's reported balance covers it: the `upcoming` view of the card
// debit-account read (ADR 0114, 2026-11-19 amendment; docs/card-settlements.md,
// Upcoming bills; issues 1414 and 1415).
//
// The `カード照合` page's `次回の引落` section
// (`GET /api/v2/reconciliation/card-debit-accounts?view=upcoming`) and an agent
// (`kogane_card-settlements_debit-accounts` with `view: "upcoming"`) both call
// `reviewUpcomingCardBills` and nothing else, so a page and an agent read one
// answer (ADR 0081).
//
// It composes two existing answers and adds one keyed read:
//
// - `reviewCardDebitAccounts` (./card-debit-accounts.ts): each card's newest
//   current statement and its debit-account answer. It grades the grant
//   (`records.read` over the whole store, the card bound against `maxRows`)
//   before anything is read, and bounds the cards at 100 (`cardsTruncated`).
// - `queryDatedState` (./dated-state.ts) for the date: the provider-reported
//   balance of each debit account, and which account entity a bank source
//   account maps to (reported state is keyed by source account). It is called
//   with `includeStatementsBeforeWindow: false`, so it neither counts the
//   statements before the payable window nor lists the scheduled payments:
//   this read uses only the state's accounts and pins no reported-state
//   context id. A read past its row bound leaves every balance `missing` with
//   `reported_state_limit_exceeded`, never cut into a partial answer.
// - `readAccountLabels` (./account-labels.ts): the labels of the account
//   entities named, as the account list shows them (ADR 0120), so a Vpass card
//   is named by its card name.
// - `EARLIER_STATEMENT_DUE_SQL`, once per card the answer names an account
//   for: the latest due date on or before the date among the card's current
//   statements of other months than its newest, a card debit already taken
//   (or taken that day) that the newest statement alone does not show.
// - `INSTITUTION_TOTALS_SQL` (packages/read-model/src/institution-totals.ts),
//   once and only when the bank's balance alone keeps a line `unknown`: the
//   total MoneyForward shows for the whole bank, put beside the line
//   (2026-12-24 amendment). `covers` never reads it.
//
// It reads, and nothing else: no lane, table, writer or command uses it.
import { CARD_DEBIT_ACCOUNT_ANSWER_RULE } from "../../../domain/src/card-debit-account-answer.ts";
import {
  CARD_UPCOMING_BILLS_RULE,
  CARD_UPCOMING_BILLS_SCHEMA,
  upcomingCardBills,
  wantsInstitutionTotal,
  type UpcomingAccountBalance,
  type UpcomingAccountInput,
  type UpcomingCardBills,
  type UpcomingCardInput,
  type UpcomingDebitAccount,
  type UpcomingInstitutionTotal,
} from "../../../domain/src/card-upcoming-bills.ts";
import {
  captureDate,
  REPORTED_STATE_ZONE,
  type ReportedAccount,
  type ReportedState,
} from "../../../domain/src/reported-state.ts";
import type { FinancialError } from "../../../domain/src/result.ts";
import { parseLocalDate } from "../../../domain/src/time.ts";
import { absentQuantity, type Quantity } from "../../../domain/src/values.ts";
import { CARD_BILL_FACTS_SQL } from "../../../read-model/src/card-bill-facts.ts";
import {
  INSTITUTION_TOTALS_SQL,
  type InstitutionTotalRow,
} from "../../../read-model/src/institution-totals.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
import type { Grant } from "../grants.ts";
import { readAccountLabels } from "./account-labels.ts";
import {
  CARD_DEBIT_ACCOUNTS_CARDS_MAX,
  reviewCardDebitAccounts,
  type CardDebitAccountCard,
} from "./card-debit-accounts.ts";
import { DatedStateLimitError, queryDatedState, storedQuantity } from "./dated-state.ts";

/** The metric a debit account's balance is read from: a deposit's point-in-time balance. */
const UPCOMING_BALANCE_METRIC = "deposit.balance";
/** The one aggregator whose totals are read (ADR 0103). */
const INSTITUTION_TOTAL_SOURCE = "moneyforward-me";

export interface UpcomingCardBillsReview extends UpcomingCardBills {
  schemaVersion: typeof CARD_UPCOMING_BILLS_SCHEMA;
  view: "upcoming";
  /** The civil date in Asia/Tokyo the bills are due from. */
  date: string;
  zone: typeof REPORTED_STATE_ZONE;
  rules: [typeof CARD_UPCOMING_BILLS_RULE, typeof CARD_DEBIT_ACCOUNT_ANSWER_RULE];
  cardsMax: number;
  /** True when more cards exist than `cardsMax`: cards past the bound are not listed. */
  cardsTruncated: boolean;
}

export type UpcomingCardBillsOutcome =
  | { ok: true; review: UpcomingCardBillsReview }
  | { ok: false; error: FinancialError };

/**
 * One card's latest provider due date on or before the date among its
 * current statements (`CARD_BILL_FACTS_SQL`) of another
 * month than its newest statement's: `?1` the card source, `?2` its source
 * account, `?3` the date, `?4` the newest statement's period (null when it
 * has none, which leaves out every statement without one). Only a civil
 * `YYYY-MM-DD` value is a due date (`date(x)=x`, as `parseLocalDate`); a
 * statement with an absent or unreadable one is not read as debited. The
 * source and source account are partition columns of both arms, so SQLite
 * pushes them into each ranking and reaches the card's statement totals by
 * `idx_bal_obs_account (source_account, metric)`, never ranking another
 * card's statements (checked without table statistics).
 */
export const EARLIER_STATEMENT_DUE_SQL = `SELECT max(payment_date) AS payment_date FROM ${CARD_BILL_FACTS_SQL}
 WHERE source_id=?1 AND source_account=?2 AND period IS NOT ?4
 AND payment_date<=?3 AND date(payment_date)=payment_date`;

/** Today's civil date in Asia/Tokyo at `now` (epoch milliseconds). */
export function tokyoDate(now: number): string {
  return new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
}

const sourceKey = (sourceId: string, sourceAccount: string) =>
  "source:" + JSON.stringify([sourceId, sourceAccount]);

interface ResolvedAccount {
  key: string;
  account: string | null;
  /** The bank source `sourceAccount` belongs to. */
  sourceId: string;
  sourceAccount: string;
  references: ReportedAccount[];
}

/**
 * The account entity a bank source account maps to in the reported state,
 * and the entity's source-account references: one entity when the source
 * account's entries name exactly one, else the source account itself.
 */
function resolveAccount(
  state: Pick<ReportedState, "accounts"> | null,
  sourceId: string,
  sourceAccount: string,
): ResolvedAccount {
  const entries = (state?.accounts ?? []).filter(
    (entry) => entry.sourceId === sourceId && entry.sourceAccount === sourceAccount,
  );
  const ids = [...new Set(entries.map((entry) => entry.accountId))];
  const account = ids.length === 1 ? ids[0] : undefined;
  if (typeof account === "string") {
    return {
      key: "entity:" + account,
      account,
      sourceId,
      sourceAccount,
      references: state!.accounts.filter((entry) => entry.accountId === account),
    };
  }
  return {
    key: sourceKey(sourceId, sourceAccount),
    account: null,
    sourceId,
    sourceAccount,
    references: entries,
  };
}

/**
 * The entity's reported balance in `unit`: the `deposit.balance` of the newest
 * capture among its references. Two references captured together that state
 * different values are a conflict; none is `missing`. Never a sum (INV06):
 * every reference is the same account.
 */
function reportedBalance(
  resolved: ResolvedAccount,
  unit: string,
  stateReason: string | null,
): UpcomingAccountBalance {
  if (stateReason !== null)
    return { balance: absentQuantity(unit, "missing", stateReason), capturedAt: null };
  const found: { balance: Quantity; capturedAt: string }[] = [];
  for (const entry of resolved.references)
    for (const balance of entry.balances) {
      if (balance.metric.metricId !== UPCOMING_BALANCE_METRIC || balance.amount.unitRef !== unit)
        continue;
      const snapshot = entry.snapshots.find((item) => item.ref === balance.snapshotRef);
      if (snapshot === undefined) throw new Error("upcoming_bill_snapshot_missing");
      found.push({ balance: balance.amount, capturedAt: snapshot.capturedAt });
    }
  if (found.length === 0)
    return { balance: absentQuantity(unit, "missing", "balance_not_reported"), capturedAt: null };
  const newest = found.reduce((a, b) => (b.capturedAt > a.capturedAt ? b : a)).capturedAt;
  const latest = found.filter((item) => item.capturedAt === newest);
  const values = new Set(latest.map((item) => JSON.stringify(item.balance.value)));
  return values.size === 1
    ? latest[0]!
    : { balance: absentQuantity(unit, "conflict", "balances_disagree"), capturedAt: newest };
}

/**
 * The total of the one MoneyForward connection confirmed to hold this account,
 * or null: no connection pins one of its source accounts, more than one row
 * does, or the connection is in error, has no fetch time or no published total.
 */
function institutionTotal(
  resolved: ResolvedAccount,
  rows: readonly InstitutionTotalRow[],
): UpcomingInstitutionTotal | null {
  const own = new Set(
    [resolved, ...resolved.references].map((entry) =>
      sourceKey(entry.sourceId, entry.sourceAccount),
    ),
  );
  const holding = rows.filter((row) =>
    (JSON.parse(row.accounts_json) as unknown[]).some(
      (account) =>
        typeof account === "string" && own.has(sourceKey(row.related_source_id, account)),
    ),
  );
  const row = holding.length === 1 ? holding[0]! : null;
  if (
    row === null ||
    row.link_state !== "ok" ||
    row.provider_last_fetched_at === null ||
    row.instrument === null
  )
    return null;
  return {
    source: INSTITUTION_TOTAL_SOURCE,
    total: storedQuantity(row.instrument, row.value_status, row.coefficient, row.scale),
    providerFetchedAt: row.provider_last_fetched_at,
    productMissing: row.product_missing === 1,
  };
}

const localDate = (value: string | null | undefined): string | null =>
  typeof value === "string" && parseLocalDate(value) !== null ? value : null;

/** The reported state on a date, as far as upcoming bills read it: its accounts. */
export type UpcomingReportedStateRead = (
  sql: SqlExecutor,
  date: string,
) => Promise<Pick<ReportedState, "accounts">>;

/**
 * The state this read builds on: without the count of the statements before
 * the payable window and without the scheduled payments, which it never uses.
 */
const readAccountsState: UpcomingReportedStateRead = (sql, date) =>
  queryDatedState(sql, { date, includeStatementsBeforeWindow: false });

/**
 * Each card's next bill on `date` (`YYYY-MM-DD`, Asia/Tokyo; the adapters pass
 * today), for whoever the grant allows. Reads only.
 */
export function reviewUpcomingCardBills(input: {
  grant: Grant;
  sql: SqlExecutor;
  date: string;
}): Promise<UpcomingCardBillsOutcome> {
  return reviewUpcomingCardBillsWith(input, readAccountsState);
}

/**
 * `reviewUpcomingCardBills` over the reported state `readState` answers. Only
 * the tests call it with another read: the full state the view read until
 * 2026-11-21, to show the answer does not depend on which one it reads.
 */
export async function reviewUpcomingCardBillsWith(
  input: { grant: Grant; sql: SqlExecutor; date: string },
  readState: UpcomingReportedStateRead,
): Promise<UpcomingCardBillsOutcome> {
  const { grant, sql, date } = input;
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(date) || parseLocalDate(date) === null)
    throw new Error("invalid_date");
  const outcome = await reviewCardDebitAccounts({ grant, sql, answersOnly: true });
  if (!outcome.ok) return outcome;
  const { items, cardsTruncated } = outcome.review;

  let state: Pick<ReportedState, "accounts"> | null = null;
  let stateReason: string | null = null;
  try {
    state = await readState(sql, date);
  } catch (error) {
    if (!(error instanceof DatedStateLimitError)) throw error;
    stateReason = "reported_state_limit_exceeded";
  }

  // Every bank account an answer or an accepted settlement names, resolved
  // once, and the first account seen of each line key.
  const resolved = new Map<string, ResolvedAccount>();
  const byKey = new Map<string, ResolvedAccount>();
  const resolve = (sourceId: string, sourceAccount: string): ResolvedAccount => {
    const id = sourceKey(sourceId, sourceAccount);
    let found = resolved.get(id);
    if (found === undefined) {
      found = resolveAccount(state, sourceId, sourceAccount);
      resolved.set(id, found);
      if (!byKey.has(found.key)) byKey.set(found.key, found);
    }
    return found;
  };
  const named = (item: CardDebitAccountCard): ResolvedAccount | null => {
    const answer = item.answer;
    if (answer.basis === "unknown") return null;
    // An owner setting names the account entity itself (ADR 0139): its line is
    // that entity's whenever the reported state lists one of its references,
    // whichever reference the answer happens to name first.
    if (answer.basis === "owner-setting") {
      const references = (state?.accounts ?? []).filter(
        (entry) => entry.accountId === answer.bankAccountId,
      );
      if (references.length > 0) {
        const shown =
          references.find(
            (entry) =>
              entry.sourceId === answer.account.bankSourceId &&
              entry.sourceAccount === answer.account.bankSourceAccount,
          ) ?? references[0]!;
        const account: ResolvedAccount = {
          key: "entity:" + answer.bankAccountId,
          account: answer.bankAccountId,
          sourceId: shown.sourceId,
          sourceAccount: shown.sourceAccount,
          references,
        };
        if (!byKey.has(account.key)) byKey.set(account.key, account);
        return account;
      }
    }
    return resolve(answer.account.bankSourceId, answer.account.bankSourceAccount);
  };

  const ids = new Set<string>();
  for (const item of items) {
    if (item.card.accountId !== null) ids.add(item.card.accountId);
    const account = named(item)?.account;
    if (account) ids.add(account);
  }
  const labels = await readAccountLabels(sql, ids);

  // Each answered card's latest statement due on or before the date, of
  // another month than its newest statement (which is a bill when it is due
  // on or after the date, and is counted below when it is already due): a
  // card debit the newest statement alone does not show.
  const earlier = await Promise.all(
    items.map(async (item) => {
      const statement = item.latestStatement;
      if (named(item) === null || statement === null) return null;
      const row = await sql.first<{ payment_date: string | null }>(EARLIER_STATEMENT_DUE_SQL, [
        item.card.sourceId,
        item.card.sourceAccount,
        date,
        statement.period,
      ]);
      return localDate(row?.payment_date);
    }),
  );

  // The latest card debit from each account due on or before the date: each
  // card's newest accepted settlement's debit per bank account, the newest
  // statement, when already due, of a card the account answers for, or that
  // card's latest statement of another month due by then. A balance captured
  // on or before it may not show it.
  const previous = new Map<string, string>();
  const debited = (key: string, value: string | null) => {
    if (value === null || value > date) return;
    const known = previous.get(key);
    if (known === undefined || value > known) previous.set(key, value);
  };
  for (const [index, item] of items.entries()) {
    for (const settled of item.settled)
      debited(
        resolve(settled.bankSourceId, settled.bankSourceAccount).key,
        localDate(settled.latest.debitDate),
      );
    const account = named(item);
    const due = localDate(
      item.latestStatement?.paymentDate?.kind === "local-date"
        ? item.latestStatement.paymentDate.value
        : null,
    );
    if (account !== null && due !== null && due < date) debited(account.key, due);
    if (account !== null) debited(account.key, earlier[index] ?? null);
  }

  const cards: UpcomingCardInput[] = items.map((item) => {
    const account = named(item);
    const answer = item.answer;
    const debitAccount: UpcomingDebitAccount =
      answer.basis === "unknown"
        ? {
            answer: "unknown",
            key: null,
            account: null,
            sourceAccount: null,
            label: null,
            since: null,
            codes: [answer.reason],
          }
        : {
            answer: answer.basis,
            key: account!.key,
            account: account!.account,
            sourceAccount: account!.sourceAccount,
            label: account!.account === null ? null : (labels.get(account!.account) ?? null),
            since:
              answer.basis === "owner-setting"
                ? localDate(answer.validFrom)
                : answer.basis === "provider-stated"
                  ? captureDate(answer.observedAt)
                  : localDate(answer.debitDate),
            codes: [...answer.codes],
          };
    const statement = item.latestStatement;
    return {
      card: {
        source: item.card.sourceId,
        sourceAccount: item.card.sourceAccount,
        label: item.card.accountId === null ? null : (labels.get(item.card.accountId) ?? null),
      },
      statement:
        statement === null
          ? null
          : {
              period: statement.period,
              paymentDate:
                statement.paymentDate?.kind === "local-date"
                  ? localDate(statement.paymentDate.value)
                  : null,
              amount: statement.amount,
            },
      settledPeriods: item.settled.flatMap((settled) =>
        settled.latest.period === null ? [] : [settled.latest.period],
      ),
      debitAccount,
    };
  });

  // The balance of every account a bill is debited from, in each unit a
  // statement of a card debited from it is in: a line compares the balance
  // in its own unit, so a card in another unit does not blank it.
  const byUnit = new Map<string, Map<string, UpcomingAccountBalance>>();
  for (const card of cards) {
    const key = card.debitAccount.key;
    if (key === null || card.statement === null) continue;
    let units = byUnit.get(key);
    if (units === undefined) {
      units = new Map();
      byUnit.set(key, units);
    }
    const unit = card.statement.amount.unitRef;
    if (units.has(unit)) continue;
    units.set(unit, reportedBalance(byKey.get(key)!, unit, stateReason));
  }
  const accounts = new Map<string, UpcomingAccountInput>(
    [...byUnit].map(([key, balances]) => [
      key,
      { balances, previousDebit: previous.get(key) ?? null },
    ]),
  );
  let answer = upcomingCardBills({ date, cards, accounts });
  if (answer.byDebitAccount.some(wantsInstitutionTotal)) {
    const rows = await sql.all<InstitutionTotalRow>(INSTITUTION_TOTALS_SQL, [
      INSTITUTION_TOTAL_SOURCE,
    ]);
    for (const [key, account] of accounts) {
      const total = institutionTotal(byKey.get(key)!, rows);
      if (total !== null) account.institutionTotal = total;
    }
    answer = upcomingCardBills({ date, cards, accounts });
  }

  return {
    ok: true,
    review: {
      schemaVersion: CARD_UPCOMING_BILLS_SCHEMA,
      view: "upcoming",
      date,
      zone: REPORTED_STATE_ZONE,
      rules: [CARD_UPCOMING_BILLS_RULE, CARD_DEBIT_ACCOUNT_ANSWER_RULE],
      cardsMax: CARD_DEBIT_ACCOUNTS_CARDS_MAX,
      ...answer,
      cardsTruncated,
    },
  };
}
