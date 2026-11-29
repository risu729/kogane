// Rule `account-connection-auto-v1` (ADR 0133 amendment 2026-11-29): which
// `connection_contains` pairs the Processor accepts by rule, and which of its
// own acceptances it withdraws, from the current reviews of the connections
// one MoneyForward run listed.
//
// A pair (connection, direct source account) is accepted only while nobody
// has decided anything about that direct source account: no
// `connection_contains` decision, under any connection reference, names it.
// A proposal is not a decision and is ignored. A direct account that the
// eligible confirmed reviews of two identity values pin is held, as in the
// candidate read (ADR 0077).
//
// The rule's own acceptance is withdrawn (a `reject` by the same rule) when no
// current review of that identity value pins the account by number any more:
// the review turned unresolved (a number that differs, ADR 0133 decision 4)
// or a later confirmed review pins other accounts. A review whose evidence
// left the views, or a connection the run did not list, keeps the
// acceptance, and a decision recorded by anyone after the rule's stops the
// rule for good: a withdrawn pair is never accepted by rule again, so a
// person decides it. Accepted containment moves no balance (ADR 0077); it is
// what the account reads show as the connection's members.
import { connectionRef, evidenceRefsOf, type ConnectionReviewFact } from "./account-candidates.ts";

export const ACCOUNT_CONNECTION_AUTO_POLICY = "account-connection-auto-v1";

/** `decision_revisions.actor_id` of the rule's decisions. */
export const ACCOUNT_CONNECTION_AUTO_ACTOR = `rule:${ACCOUNT_CONNECTION_AUTO_POLICY}`;

/** One stored `connection_contains` row and the actor of its decision. */
export interface ContainmentRow {
  id: string;
  fromRef: string;
  toRef: string;
  status: "proposed" | "accepted" | "rejected" | "released";
  createdAt: string;
  actorId: string;
}

export interface ConnectionDecision {
  /** `connection:<producer>/<key>`. */
  fromRef: string;
  producerId: string;
  connectionKey: string;
  /** `source_account:<id>`. */
  toRef: string;
  directSourceAccountId: string;
  /** The triple's stored rows when planned; the decision is the next one. */
  rows: number;
  /** The newest decision's creation time on the direct account (any connection), or null. */
  newestOnDirect: string | null;
  evidenceRefs: string[];
  reviewRevision: number;
}

export interface ConnectionDecisionPlan {
  accept: ConnectionDecision[];
  withdraw: ConnectionDecision[];
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const newer = (a: ContainmentRow, b: ContainmentRow): boolean =>
  a.createdAt !== b.createdAt ? a.createdAt > b.createdAt : a.id > b.id;
const SOURCE_ACCOUNT = "source_account:";

/**
 * The rule's decisions on the current reviews of the connections one run
 * listed, and every stored `connection_contains` row on each direct source
 * account those reviews pin or the rule accepted under them. Of two
 * producers' reviews of one identity value, the first reference (sorted)
 * is accepted; the other then reads it as recorded.
 */
export function planConnectionDecisions(
  reviews: readonly ConnectionReviewFact[],
  rows: readonly ContainmentRow[],
): ConnectionDecisionPlan {
  const ordered = [...reviews].sort((a, b) =>
    byText(
      connectionRef(a.producerId, a.connectionKey),
      connectionRef(b.producerId, b.connectionKey),
    ),
  );
  const decided = new Map<string, ContainmentRow[]>();
  for (const row of rows) {
    if (row.status === "proposed") continue;
    const list = decided.get(row.toRef) ?? [];
    list.push(row);
    decided.set(row.toRef, list);
  }
  const pins = (review: ConnectionReviewFact, direct: string): boolean =>
    review.status === "confirmed" &&
    review.evidenceEligible &&
    review.directSourceAccountIds.includes(direct);
  // Identity values whose eligible confirmed reviews pin each direct account.
  const claims = new Map<string, Set<string>>();
  for (const review of ordered)
    for (const direct of review.directSourceAccountIds) {
      if (!pins(review, direct)) continue;
      const set = claims.get(direct) ?? new Set<string>();
      set.add(review.connectionKey);
      claims.set(direct, set);
    }
  const decision = (
    review: ConnectionReviewFact,
    direct: string,
    newest: ContainmentRow | null,
  ): ConnectionDecision => {
    const fromRef = connectionRef(review.producerId, review.connectionKey);
    const toRef = `${SOURCE_ACCOUNT}${direct}`;
    return {
      fromRef,
      producerId: review.producerId,
      connectionKey: review.connectionKey,
      toRef,
      directSourceAccountId: direct,
      rows: rows.filter((row) => row.fromRef === fromRef && row.toRef === toRef).length,
      newestOnDirect: newest?.createdAt ?? null,
      evidenceRefs: evidenceRefsOf(review),
      reviewRevision: review.revision,
    };
  };

  const accept: ConnectionDecision[] = [];
  const taken = new Set<string>();
  for (const review of ordered)
    for (const direct of [...review.directSourceAccountIds].sort(byText)) {
      const toRef = `${SOURCE_ACCOUNT}${direct}`;
      if (
        !pins(review, direct) ||
        (claims.get(direct)?.size ?? 0) > 1 ||
        decided.has(toRef) ||
        taken.has(toRef)
      )
        continue;
      taken.add(toRef);
      accept.push(decision(review, direct, null));
    }

  const withdraw: ConnectionDecision[] = [];
  for (const [toRef, list] of [...decided].sort(([a], [b]) => byText(a, b))) {
    let newest = list[0]!;
    for (const row of list) if (newer(row, newest)) newest = row;
    if (newest.status !== "accepted" || newest.actorId !== ACCOUNT_CONNECTION_AUTO_ACTOR) continue;
    const review = ordered.find(
      (entry) => connectionRef(entry.producerId, entry.connectionKey) === newest.fromRef,
    );
    if (review === undefined || !review.evidenceEligible) continue;
    const direct = toRef.slice(SOURCE_ACCOUNT.length);
    // Any current confirmed review of the identity value that still pins the
    // account, whichever producer's, keeps the acceptance.
    if (
      ordered.some(
        (entry) =>
          entry.connectionKey === review.connectionKey &&
          entry.status === "confirmed" &&
          entry.directSourceAccountIds.includes(direct),
      )
    )
      continue;
    withdraw.push(decision(review, direct, newest));
  }
  return { accept, withdraw };
}
