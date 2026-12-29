// A small cash book remembers one posting per event. Compare each prefix of
// the book with a historical read of the complete, shuffled revision chains.
import { expect, test } from "bun:test";
import {
  RECONSTRUCTION_FOLD_V2,
  reconstructState,
  selectKnowledge,
  type ProvisionalEventRevision,
} from "../src/reconstruction.ts";
import { ok, q, quantityText } from "./helpers.ts";
import { between, pick, seededRandom, seeds, shuffled, type Random } from "./property.ts";
import {
  A,
  B,
  START_DATE,
  END_DATE,
  EPOCH,
  balance,
  endBalance,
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

function display(unit: Account["unit"], minor: bigint): string {
  if (unit === "JPY") return String(minor);
  const magnitude = minor < 0n ? -minor : minor;
  const cents = String(magnitude % 100n)
    .padStart(2, "0")
    .replace(/0+$/u, "");
  return `${minor < 0n ? "-" : ""}${magnitude / 100n}${cents ? "." + cents : ""}`;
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
    const row =
      posting === null
        ? rev({ ...fields, state: "unknown", unknownReason: "conflicting_evidence", times: [] })
        : rev({
            ...fields,
            state: posting.pending ? "requested" : posting.minor < 0n ? "debited" : "credited",
            times: [on(posting.date)],
            legs: [
              leg({
                accountId: posting.account.accountId,
                role: posting.minor < 0n ? "decrease" : "increase",
                quantity: q(
                  posting.account.unit,
                  display(
                    posting.account.unit,
                    posting.minor < 0n ? -posting.minor : posting.minor,
                  ),
                ),
              }),
            ],
          });
    last.set(id, row);
    return row;
  });
}

function reported(end: boolean) {
  return side(
    end ? END_DATE : START_DATE,
    accounts.map(({ accountId, unit, opening }) => {
      const fields = {
        ref: `balance:test:${end ? "end" : "start"}:${accountId}:${unit}`,
        accountId,
        quantity: q(unit, display(unit, opening)),
      };
      return end ? endBalance("0", fields) : balance(fields);
    }),
  );
}

function bookAt(changes: Change[], cut: number) {
  const book = new Map<number, Posting>();
  for (const { id, posting } of changes.slice(0, cut)) {
    if (posting === null) book.delete(id);
    else book.set(id, posting);
  }
  return accounts.map((account) => {
    let applied = 0n,
      pending = 0n,
      appliedCount = 0,
      pendingCount = 0;
    for (const row of book.values()) {
      if (row.account !== account || !row.date.startsWith("2026-03-")) continue;
      if (row.pending) {
        pending += row.minor;
        pendingCount++;
      } else {
        applied += row.minor;
        appliedCount++;
      }
    }
    return { applied, pending, appliedCount, pendingCount };
  });
}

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
        const { applied, pending, appliedCount, pendingCount } = book[index]!;
        expect({
          cut,
          accountId,
          unit,
          balance: quantityText(cell.reconstructed),
          applied: quantityText(cell.applied.total),
          appliedCount: cell.applied.count,
          pending: quantityText(cell.pending.total),
          pendingCount: cell.pending.count,
          remainder: quantityText(cell.explanation.remainder),
          late: quantityText(cell.explanation.lateRecorded!.total),
        }).toEqual({
          cut,
          accountId,
          unit,
          balance: display(unit, opening + applied),
          applied: display(unit, applied),
          appliedCount,
          pending: display(unit, pending),
          pendingCount,
          remainder: display(unit, -applied),
          late: display(unit, applied - baseline[index]!.applied),
        });
      }
    }
  });
}
