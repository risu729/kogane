// The change of each balance of a cash answer split by the rows its bank newly
// listed (docs/reconstructed-state.md, "The change by the bank's list"; ADR
// 0052, amendment of 2026-12-26). It finds the balance each end's collection
// run read, reads that same run's list once for the whole scope, links each
// new row to the events in force at the answer's cut, and leaves the split to
// packages/domain/src/listed-rows.ts. Read-only.
import { aliasClassText } from "../../../domain/src/economic-contract.ts";
import type { SelectedAdoptedRevision } from "../../../domain/src/knowledge-selector.ts";
import {
  type ListedBalance,
  type ListedRow,
  type ListedRowsReason,
  type ListedRowsSplit,
  type ListedSide,
  splitByListedRows,
} from "../../../domain/src/listed-rows.ts";
import type { UncountedReportedState } from "../../../domain/src/reported-state.ts";
import { declaredAliasClass, PROVIDER_ID_ORIGIN } from "../../../domain/src/row-identity.ts";
import { decimalFromString } from "../../../domain/src/values.ts";
import {
  LISTED_ROWS_BOUND,
  LISTED_ROWS_RULES,
  LISTED_ROWS_SQL,
  type ListedRowsAsk,
  type ListedRowsRow,
  type ListedRowsRule,
} from "../../../read-model/src/listed-rows.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
import { storedQuantity } from "./dated-state.ts";

/** One (account, unit) of the answer: its change split, or the reason it is not. */
export interface ListedRowsChange {
  accountId: string;
  unitRef: string;
  reason: ListedRowsReason | null;
  start: ListedBalance | null;
  end: ListedBalance | null;
  split: ListedRowsSplit | null;
}
/** The list parses one change was split by: `[accountId, unitRef, start, end]`. */
export type ListedRowsPin = [string, string, number[], number[]];

export interface ListedRowsAnswer {
  changes: ListedRowsChange[];
  pins: ListedRowsPin[];
}

interface Found {
  rule: ListedRowsRule;
  sourceAccount: string;
  artifact: number;
  balance: ListedBalance;
}

/** The balance of one account and unit a rule reads in one dated state, each once. */
function balancesOf(state: UncountedReportedState, accountId: string, unitRef: string): Found[] {
  const found: Found[] = [];
  for (const entry of state.accounts) {
    if (entry.accountId !== accountId) continue;
    const rule = LISTED_ROWS_RULES.find((candidate) => candidate.sourceId === entry.sourceId);
    if (rule === undefined) continue;
    for (const balance of entry.balances) {
      const snapshot = entry.snapshots.find((candidate) => candidate.ref === balance.snapshotRef);
      if (
        snapshot?.parserName !== rule.balanceParser ||
        balance.providerMetric !== rule.balanceMetric ||
        balance.amount.unitRef !== unitRef
      )
        continue;
      found.push({
        rule,
        sourceAccount: entry.sourceAccount,
        artifact: Number(balance.snapshotRef.slice("artifact:".length)),
        balance: {
          ref: balance.ref,
          snapshotRef: balance.snapshotRef,
          capturedAt: snapshot.capturedAt,
          amount: balance.amount,
        },
      });
    }
  }
  return found;
}

const day = (text: string | null): string | null => {
  const match = /^(\d{4})[/-]?(\d{2})[/-]?(\d{2})$/u.exec(text ?? "");
  return match === null ? null : `${match[1]}-${match[2]}-${match[3]}`;
};

/** The days one page covers: in its key (one month of SMBC), or on its rows (SBI Shinsei). */
function periodOf(row: ListedRowsRow): { from: string; to: string } | null {
  const key = /^transactions\/(\d{8})-(\d{8})\.normalized\.json$/u.exec(row.artifact_key);
  const from = day(key?.[1] ?? row.period_from);
  const to = day(key?.[2] ?? row.period_to);
  return from === null || to === null ? null : { from, to };
}

/** The bank's own order, newest first: the page's last day, then the place on the page. */
const placeOf = (row: ListedRowsRow): number =>
  Number(/\[(\d+)\]$/u.exec(row.raw_locator ?? "")?.[1] ?? Number.NaN);

type HoldersOf = (row: ListedRowsRow, found: Found) => ListedRow["events"];

function sideOf(found: Found, rows: readonly ListedRowsRow[], holders: HoldersOf): ListedSide {
  const pages = new Map(rows.map((row) => [row.parse_run_id, periodOf(row)]));
  const listed = rows
    .filter((row) => row.id !== null)
    .map((row) => ({ row, to: periodOf(row)?.to ?? "", place: placeOf(row) }))
    .sort((a, b) => (a.to === b.to ? a.place - b.place : a.to < b.to ? 1 : -1));
  const periods = [...pages.values()];
  const readable = listed.every(
    ({ row, place }) =>
      row.identity_origin === PROVIDER_ID_ORIGIN &&
      row.external_id !== null &&
      row.as_of !== null &&
      row.currency !== null &&
      !Number.isNaN(place),
  );
  return {
    balance: found.balance,
    periods: periods.includes(null) ? null : (periods as { from: string; to: string }[]),
    rows: readable
      ? listed.map(({ row }): ListedRow => {
          const after =
            row.balance_after === null ? null : decimalFromString(`${row.balance_after}`);
          return {
            ref: `transaction:${String(row.id)}`,
            id: row.external_id!,
            date: row.as_of!.slice(0, 10),
            amount: storedQuantity(row.currency!, row.value_status, row.coefficient, row.scale),
            description: row.description === "" ? null : row.description,
            balanceAfter: after?.ok === true ? after.value : null,
            events: holders(row, found),
          };
        })
      : null,
  };
}

/**
 * The events in force at the cut that claim a row, by its key or by the bank's
 * own id; null when only an event the log does not place at the cut does.
 */
function holdersAt(
  revisions: readonly SelectedAdoptedRevision[],
): (accountId: string) => HoldersOf {
  const held = new Map<string, Set<string>>();
  const unplaced = new Set<string>();
  for (const { status, eventId, claims } of revisions)
    for (const claim of claims) {
      if (claim.book !== "cash-movement") continue;
      const refs = [`key ${claim.key}`];
      if (claim.aliasClass !== null) refs.push(`alias ${claim.aliasClass}`);
      for (const ref of refs)
        if (status === "active") held.set(ref, (held.get(ref) ?? new Set()).add(eventId));
        else unplaced.add(ref);
    }
  return (accountId) => (row, found) => {
    const alias = declaredAliasClass({
      sourceId: found.rule.sourceId,
      parserName: found.rule.listParser,
      sourceAccount: found.sourceAccount,
      extra: { id: row.meisai_id, txnReferenceNo: row.reference_no },
      accountId,
    });
    const refs = [`key ${row.consumption_key ?? ""}`];
    if (alias !== null) refs.push(`alias ${aliasClassText(alias)}`);
    const events = [...new Set(refs.flatMap((ref) => [...(held.get(ref) ?? [])]))].sort();
    return events.length === 0 && refs.some((ref) => unplaced.has(ref)) ? null : events;
  };
}

const parsesOf = (rows: readonly ListedRowsRow[]): number[] =>
  [...new Set(rows.map((row) => row.parse_run_id))].sort((a, b) => a - b);
/** Another account's page, which says nothing of this one. */
const foreign = (row: ListedRowsRow): boolean => row.id === null && periodOf(row) === null;

/** The changes of `cells`, in their order, read with at most one statement. */
export async function readListedRows(
  sql: SqlExecutor,
  input: {
    cells: readonly { accountId: string; unitRef: string }[];
    start: UncountedReportedState;
    end: UncountedReportedState;
    /** Each account's mapped sources: whether its bank is one the rules name. */
    sources: readonly { account_id: string; source_id: string }[];
    /** The revisions of the scope at the answer's cut. */
    revisions: readonly SelectedAdoptedRevision[];
  },
): Promise<ListedRowsAnswer> {
  const asks: ListedRowsAsk[] = [];
  const ask = (found: Found): number =>
    asks.push({
      artifact: found.artifact,
      account: found.sourceAccount,
      source: found.rule.sourceId,
      dataset: found.rule.listDataset,
      parser: found.rule.listParser,
    }) - 1;
  const planned = input.cells.map(({ accountId, unitRef }) => {
    const start = balancesOf(input.start, accountId, unitRef);
    const end = balancesOf(input.end, accountId, unitRef);
    const [from] = start;
    const [to] = end;
    const supported = input.sources.some(
      (row) =>
        row.account_id === accountId &&
        LISTED_ROWS_RULES.some((rule) => rule.sourceId === row.source_id),
    );
    const base = {
      accountId,
      unitRef,
      start: start.length === 1 ? from!.balance : null,
      end: end.length === 1 ? to!.balance : null,
    };
    const reason: ListedRowsReason | null =
      !supported && start.length + end.length === 0
        ? "bank_not_supported"
        : start.length > 1 || end.length > 1
          ? "balance_unusable"
          : from === undefined
            ? "start_balance_missing"
            : to === undefined
              ? "end_balance_missing"
              : from.rule !== to.rule || from.sourceAccount !== to.sourceAccount
                ? "balance_unusable"
                : from.artifact === to.artifact
                  ? "same_capture_as_start"
                  : null;
    return reason === null
      ? { ...base, reason, from: from!, to: to!, asked: [ask(from!), ask(to!)] as const }
      : { ...base, reason };
  });
  const rows =
    asks.length === 0 ? [] : await sql.all<ListedRowsRow>(LISTED_ROWS_SQL, [JSON.stringify(asks)]);
  // Past the bound no list is known whole: each asked change says so, the fold is answered.
  const tooLong = rows.length > LISTED_ROWS_BOUND;
  const byAsk = new Map<number, ListedRowsRow[]>();
  for (const row of rows) {
    if (foreign(row)) continue;
    const list = byAsk.get(row.ask);
    if (list === undefined) byAsk.set(row.ask, [row]);
    else list.push(row);
  }
  const holders = holdersAt(input.revisions);
  const pins: ListedRowsPin[] = [];
  const changes = planned.map((plan): ListedRowsChange => {
    const { accountId, unitRef, start, end } = plan;
    const none = { accountId, unitRef, start, end, split: null };
    if (plan.reason !== null) return { ...none, reason: plan.reason };
    if (tooLong) return { ...none, reason: "list_too_long" };
    const [before, after] = plan.asked.map((index) => byAsk.get(index) ?? []) as [
      ListedRowsRow[],
      ListedRowsRow[],
    ];
    pins.push([accountId, unitRef, parsesOf(before), parsesOf(after)]);
    const result = splitByListedRows({
      start: sideOf(plan.from, before, holders(accountId)),
      end: sideOf(plan.to, after, holders(accountId)),
      balanceAfterRow: plan.from.rule.balanceAfterRow,
    });
    return result.ok
      ? { ...none, reason: null, split: result.split }
      : { ...none, reason: result.reason };
  });
  return { changes, pins };
}
