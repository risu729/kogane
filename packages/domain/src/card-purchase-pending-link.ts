// The pending-link rule `card-purchase-pending-link-v1` (ADR 0002, amendment
// 2026-12-11; ADR 0001, INV07 amendment 2026-12-11). The owner reversed the
// 2026-12-04 decision that pending-to-posted links stay decisions of a person
// or an MCP client (manual decision lanes plan, §4.2) on 2026-12-11: the
// purchase lane links a pending purchase whose row has left the display to
// the one posted purchase that states the same usage date, the same exact
// amount and the same merchant, when nothing else on that card that day
// could be either of them.
//
// This module is the decision only: which pair the rule takes, and why it
// leaves every other pair to review. It reads nothing and writes nothing; the
// lane (services/processor/src/card-purchase-job.ts) reads the events and
// writes the merge under its guards.
import { amountsEqual, foldCounterparty } from "./reconcile.ts";
import type { Quantity } from "./values.ts";

export const PENDING_LINK_POLICY = "card-purchase-pending-link-v1";
/**
 * The reason the rule's `proposal:` and relation decisions carry. The merge
 * itself is a revision of the purchase lane, recorded under the lane's actor
 * like every other revision it writes, so the lane's audit record counts it.
 */
export const PENDING_LINK_REASON = `${PENDING_LINK_POLICY}:equal-usage-amount-merchant`;

/** Why the rule leaves a pair to review, as the lane counts it (closed). */
export const PENDING_LINK_REFUSALS = [
  /** The pending-origin event is not a retired single-key pending event (`provider_status_absent`). */
  "pending_not_retired",
  /** The posted event is not a captured single-key posted event. */
  "posted_not_captured",
  /** Kind, usage date, exact amount or folded merchant differ, or a merchant is missing. */
  "facts_differ",
  /** Another live event of the card account states the same facts, or the day could not be read whole. */
  "not_unique",
  /** No complete recognition pass has started since the pending event was retired. */
  "recognition_pass_pending",
  /**
   * A person or an MCP client decided about either event or about a link of
   * the same two rows (the lane's `reviewed` check): the rule never overrides
   * a review.
   */
  "reviewed",
] as const;
export type PendingLinkRefusal = (typeof PENDING_LINK_REFUSALS)[number];

/** One live recognised event of the card account on the pair's usage date, as the lane read it. */
export interface SameDayEvent {
  eventId: string;
  revision: number;
  kind: string;
  state: string;
  unknownReason: string | null;
  /** When the live revision was written (`economic_event_revisions.created_at`, an ISO instant). */
  createdAt: string;
  usageDate: string;
  amount: Quantity;
  /** The role of every key the live revision holds. */
  roles: readonly string[];
  /** The merchant of every row the live revision's keys cite. */
  counterparties: readonly (string | null)[];
}

export type PendingLinkVerdict = { ok: true } | { ok: false; reason: PendingLinkRefusal };

const refuse = (reason: PendingLinkRefusal): PendingLinkVerdict => ({ ok: false, reason });

/**
 * Whether the rule links `pendingEventId` to `postedEventId`. `events` is
 * every live recognised event of the card account on the pending event's
 * usage date (both events among them), or null when the read was cut by its
 * bound. `completedCycleStartedAt` is when the last complete recognition pass
 * started (null when none has completed since the rule shipped).
 *
 * The rule takes the pair only when all of these hold:
 *  - the pending-origin event is retired: state `unknown` with
 *    `provider_status_absent`, holding its one pending key. An authorized
 *    event is still on display and may yet post with another amount; an
 *    `unknown` with `conflicting_evidence` is a reviewer's split;
 *  - the posted event is `captured`, holding its one posted key;
 *  - same kind, same usage date, exactly equal amounts, and merchants that
 *    fold to the same text (`foldCounterparty`), neither missing;
 *  - two-sided unique: of all live events of the card account that day, of
 *    any state and any number of keys, exactly these two state that kind,
 *    amount and merchant. Two real purchases of one amount at one shop on one
 *    day (SC03) are two such events at least on one side, so the rule never
 *    picks one of them;
 *  - a complete recognition pass started after the pending event was
 *    retired, so a pending row the provider still shows under a new key (a
 *    MyJCB row that moved position, a Vpass row across a page boundary) has
 *    been recognised as its own event first, and the pair is then not unique.
 */
export function pendingLinkVerdict(input: {
  pendingEventId: string;
  postedEventId: string;
  events: readonly SameDayEvent[] | null;
  completedCycleStartedAt: string | null;
}): PendingLinkVerdict {
  const { events } = input;
  if (events === null) return refuse("not_unique");
  const pending = events.find((event) => event.eventId === input.pendingEventId);
  const posted = events.find((event) => event.eventId === input.postedEventId);
  if (
    pending === undefined ||
    pending.state !== "unknown" ||
    pending.unknownReason !== "provider_status_absent" ||
    pending.roles.length !== 1 ||
    pending.roles[0] !== "pending"
  )
    return refuse("pending_not_retired");
  if (
    posted === undefined ||
    posted.eventId === pending.eventId ||
    posted.state !== "captured" ||
    posted.roles.length !== 1 ||
    posted.roles[0] !== "posted"
  )
    return refuse("posted_not_captured");
  const merchant = foldCounterparty(pending.counterparties[0] ?? null);
  if (
    merchant === null ||
    pending.kind !== posted.kind ||
    pending.usageDate !== posted.usageDate ||
    !amountsEqual(pending.amount, posted.amount) ||
    foldCounterparty(posted.counterparties[0] ?? null) !== merchant
  )
    return refuse("facts_differ");
  const alike = events.filter(
    (event) =>
      event.kind === pending.kind &&
      event.usageDate === pending.usageDate &&
      amountsEqual(event.amount, pending.amount) &&
      event.counterparties.some((text) => foldCounterparty(text) === merchant),
  );
  if (
    alike.length !== 2 ||
    !alike.includes(pending) ||
    !alike.includes(posted) ||
    new Set(events.map((event) => event.eventId)).size !== events.length
  )
    return refuse("not_unique");
  if (
    input.completedCycleStartedAt === null ||
    !(pending.createdAt < input.completedCycleStartedAt)
  )
    return refuse("recognition_pass_pending");
  return { ok: true };
}
