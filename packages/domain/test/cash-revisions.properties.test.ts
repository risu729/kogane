// A small cash book remembers one posting per event. Compare each prefix of
// the book with a historical read of the complete, shuffled revision chains.
import { expect, test } from "bun:test";
import {
  RECONSTRUCTION_FOLD_V2,
  reconstructState,
  selectKnowledge,
  type ProvisionalEventRevision,
} from "../src/reconstruction.ts";
import type { Quantity } from "../src/values.ts";
import { exact, ok, q } from "./helpers.ts";
import { between, pick, seededRandom, seeds, shuffled, type Random } from "./property.ts";
import {
  A,
  B,
  START_CAPTURE,
  END_CAPTURE,
  START_DATE,
  END_DATE,
  EPOCH,
  balance,
  eventSet,
  leg,
  on,
  request,
  rev,
  side,
} from "./reconstruction-fixture.ts";

// All book arithmetic is in signed whole yen or cents. The large opening
// balance makes a conversion to JavaScript Number observable even at one yen.
const accounts = [
  { accountId: A, unit: "JPY", opening: 9_007_199_254_740_993n },
  { accountId: A, unit: "USD", opening: 133n },
  { accountId: B, unit: "JPY", opening: 0n },
  { accountId: B, unit: "USD", opening: -1300n },
] as const;
type Account = (typeof accounts)[number];

// Encode input as provider decimals. Decode the result separately so an
// incorrect decimal placement in the input cannot also change the oracle.
function amount(unit: Account["unit"], minor: bigint): Quantity {
  if (unit === "JPY") return q(unit, String(minor));
  const digits = String(minor < 0n ? -minor : minor).padStart(3, "0");
  return q(unit, `${minor < 0n ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`);
}

function minorUnits(unit: Account["unit"], quantity: Quantity): bigint {
  if (quantity.unitRef !== unit) throw new Error(`expected ${unit}, got ${quantity.unitRef}`);
  const { coefficient, scale } = exact(quantity);
  return BigInt(coefficient) * 10n ** BigInt((unit === "USD" ? 2 : 0) - scale);
}

interface Posting {
  account: Account;
  minor: bigint;
  date: string;
  pending: boolean;
}
type Change = { id: number; posting: Posting | null };

function history(random: Random): Change[] {
  const debit = { account: accounts[0], minor: -1n, date: "2026-03-10", pending: false };
  const changes: Change[] = [
    { id: 1, posting: debit },
    { id: 2, posting: debit },
    { id: 1, posting: null },
    { id: 1, posting: { ...debit, account: accounts[3], minor: 505n } },
    { id: 3, posting: { ...debit, pending: true } },
    { id: 3, posting: { ...debit, date: "2026-04-01" } },
  ];
  // A withdrawn event may return with a corrected account, day or amount.
  const live = new Set([1, 2, 3]);
  for (let i = 0; i < 14; i++) {
    const id = between(random, 1, 6);
    if (live.delete(id)) {
      changes.push({ id, posting: null });
      continue;
    }
    live.add(id);
    const minor = BigInt(pick(random, [1, 10, 101, 1000, between(random, 1, 100_000)]));
    const pending = random() < 0.25;
    changes.push({
      id,
      posting: {
        account: pick(random, accounts),
        minor: pending || random() < 0.5 ? -minor : minor,
        date: pick(random, ["2026-02-28", "2026-03-02", "2026-03-10", "2026-03-30", "2026-04-01"]),
        pending,
      },
    });
  }
  return changes;
}

/** Encode the input before asking at any cut, so future revisions are present. */
function revisions(changes: Change[]): ProvisionalEventRevision[] {
  const last = new Map<number, ProvisionalEventRevision>();
  return changes.map(({ id, posting }, index) => {
    const prior = last.get(id);
    const eventId = `event:test:${id}`;
    const revision = (prior?.revision ?? 0) + 1;
    if (prior) prior.supersededBy = `${eventId}@${revision}`;
    const fields = { eventId, revision, commit: index + 1 };
    let row: ProvisionalEventRevision;
    if (posting === null) {
      row = rev({ ...fields, state: "unknown", unknownReason: "conflicting_evidence", times: [] });
    } else {
      const { account, minor, date, pending } = posting;
      const debit = minor < 0n;
      row = rev({
        ...fields,
        state: pending ? "requested" : debit ? "debited" : "credited",
        times: [on(date)],
        legs: [
          leg({
            accountId: account.accountId,
            role: debit ? "decrease" : "increase",
            quantity: amount(account.unit, debit ? -minor : minor),
          }),
        ],
      });
    }
    last.set(id, row);
    return row;
  });
}

function reported(end: boolean) {
  const label = end ? "end" : "start";
  return side(
    end ? END_DATE : START_DATE,
    accounts.map(({ accountId, unit, opening }) =>
      balance({
        ref: `balance:test:${label}:${accountId}:${unit}`,
        snapshotRef: `artifact:test:${label}`,
        capturedAt: end ? END_CAPTURE : START_CAPTURE,
        accountId,
        quantity: amount(unit, opening),
      }),
    ),
  );
}

function bookAt(changes: Change[], cut: number) {
  const book = new Map<number, Posting>();
  for (const { id, posting } of changes.slice(0, cut)) {
    if (posting === null) book.delete(id);
    else book.set(id, posting);
  }
  return accounts.map((account) => {
    const appliedIds: string[] = [],
      pendingIds: string[] = [];
    let applied = 0n,
      pending = 0n;
    for (const [id, row] of book) {
      if (row.account !== account || !row.date.startsWith("2026-03-")) continue;
      if (row.pending) {
        pending += row.minor;
        pendingIds.push(`event:test:${id}`);
      } else {
        applied += row.minor;
        appliedIds.push(`event:test:${id}`);
      }
    }
    return { applied, pending, appliedIds: appliedIds.sort(), pendingIds: pendingIds.sort() };
  });
}

// Two equal debits on the same day must stay distinct. After withdrawal
// the sum alone cannot tell us which debit survived.
const eventIds = (refs: string[]) => refs.map((ref) => ref.split("@")[0]).sort();

for (const seed of seeds(1, 24)) {
  test(`cash reconstruction agrees with an integer book at every cut, seed ${seed}`, () => {
    const random = seededRandom(seed);
    const changes = history(random);
    const rows = revisions(changes);
    for (let cut = 1; cut <= changes.length; cut++) {
      const previous = Math.max(1, cut - 1);
      const book = bookAt(changes, cut);
      const baseline = bookAt(changes, previous);
      const set = eventSet(shuffled(random, rows));
      const at = (commitSeq: number) => ({ coreEpoch: EPOCH, commitSeq });
      const { state } = ok(
        reconstructState({
          request: request({ accountIds: [A, B], knowledgeCut: at(cut) }),
          policy: RECONSTRUCTION_FOLD_V2,
          start: reported(false),
          end: reported(true),
          selection: ok(selectKnowledge(set, at(cut))).selection,
          baseline: ok(selectKnowledge(set, at(previous))).selection,
        }),
      );
      expect(state.cells).toHaveLength(accounts.length);
      for (const [index, { accountId, unit, opening }] of accounts.entries()) {
        const cell = state.cells.find(
          (row) => row.accountId === accountId && row.unitRef === unit,
        )!;
        const { applied, pending, appliedIds, pendingIds } = book[index]!;
        expect({
          cut,
          accountId,
          unit,
          balance: minorUnits(unit, cell.reconstructed),
          applied: minorUnits(unit, cell.applied.total),
          appliedIds: eventIds(cell.applied.refs),
          pending: minorUnits(unit, cell.pending.total),
          pendingIds: eventIds(cell.pending.refs),
          remainder: minorUnits(unit, cell.explanation.remainder),
          late: minorUnits(unit, cell.explanation.lateRecorded!.total),
        }).toEqual({
          cut,
          accountId,
          unit,
          balance: opening + applied,
          applied,
          appliedIds,
          pending,
          pendingIds,
          remainder: -applied,
          late: applied - baseline[index]!.applied,
        });
      }
    }
  });
}
