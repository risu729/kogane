// The wire shape of `GET /api/v2/card-purchases`, and of the same page as the
// agent API's `kogane.purchases.explain` returns it (its `data`, without the
// review affordances). Shape only: the client never recalculates a figure, and
// a response that adds a combined total, calls a settlement a purchase expense
// or claims complete history is refused rather than displayed.
import {
  CARD_PURCHASE_ACTIONS,
  CARD_PURCHASE_SOURCES,
  CARD_USAGE_EXCLUSIONS,
  CARD_USAGE_UNRECOGNIZED_REASONS,
} from "../../domain/src/card-purchase.ts";
import {
  CARD_PURCHASE_REVIEW_AFFORDANCES,
  CARD_PURCHASE_STATEMENT_REASONS,
  type AgentCardPurchasePage,
  type CardPurchasePage,
} from "../../domain/src/card-purchase-view.ts";
import {
  CARD_USE_NOTICE_LIST_MAX,
  NOTICE_OUTSIDE_SUBTOTAL_REASONS,
  SHOWN_NOTICE_ISSUERS,
} from "../../domain/src/card-use-notice-view.ts";
import {
  EVENT_STATES,
  UNKNOWN_STATE_REASONS,
  validSourceFactRef,
} from "../../domain/src/events.ts";
import {
  PENDING_POSTED_ACTIONS,
  PENDING_POSTED_BLOCKERS,
  PENDING_POSTED_RELATION_KIND,
  pendingPostedRelation,
} from "../../domain/src/pending-posted-review.ts";
import {
  PROPOSAL_STATUSES,
  RATIONALE_CODES,
  REJECTION_CONDITION_CODES,
} from "../../domain/src/reconcile.ts";
import { validInstantText, validLocalDateText, validTemporalValue } from "../../domain/src/time.ts";
import { validQuantity } from "../../domain/src/values.ts";

const CARD_PURCHASE_PAGE_LIMIT = 50;
const CARD_PURCHASE_HISTORY_LIMIT = 20;
const CARD_PURCHASE_CANDIDATE_LIMIT = 10;
/**
 * Statements the summary may list. The server lists one per (account, source,
 * period) of the filter's posted events, uncapped, and refuses a filter past
 * `CARD_PURCHASE_SUMMARY_LIMIT` live events (`packages/application`, which
 * this package may not import): each listed statement rests on one of them.
 */
export const CARD_PURCHASE_STATEMENT_TOTALS_LIMIT = 10_000;
const EVENT_ID = /^(?:purchase|refund)_[0-9a-f]{64}$/u;
const PERIOD = /^[0-9]{4}-(?:0[1-9]|1[0-2])$/u;
const UNIT_KEYS = ["unitRef", "captured", "authorized", "capturedRefunds", "authorizedRefunds"];
const SUMMARY_KEYS = [
  "units",
  "unresolved",
  "events",
  "statementTotals",
  "settlementAddsPurchaseExpense",
];
const STATEMENT_TOTAL_KEYS = ["sourceId", "accountId", "period", "ref", "total"];
const COVERAGE_KEYS = [
  "scope",
  "completeTransactionHistory",
  "unsupportedShapes",
  "unrecognizedCurrentRows",
  "unrecognizedReasons",
  "refundsAllocated",
  "limit",
];
const NOTICES_KEYS = ["issuers", "since", "items", "count", "subtotal", "hidden"];
const NOTICES_HIDDEN_KEYS = ["onStatement", "cancelled", "otherCurrency", "unpairedReversals"];
const NOTICE_KEYS = [
  "noticeId",
  "artifactId",
  "sourceId",
  "accountId",
  "cardName",
  "usageDate",
  "usedAt",
  "counterparty",
  "amount",
  "receivedAt",
  "outsideSubtotal",
];
const NOTICE_ID = /^card_use_notice:[1-9][0-9]*$/u;
const UNRECOGNIZED_REASONS_KEYS = ["complete", "counts"];
const UNRECOGNIZED_COUNT_KEYS = ["sourceId", "reasonCode", "rows"];
const ITEM_KEYS = [
  "eventId",
  "revision",
  "kind",
  "state",
  "unknownReason",
  "sourceId",
  "accountId",
  "usageDate",
  "statementPeriod",
  "amount",
  "lastKnownAmount",
  "sourceRows",
  "statement",
  "settlement",
  "history",
  "historyTruncated",
  "candidates",
  "explanationRefs",
];
const CANDIDATE_KEYS = [
  "proposalId",
  "proposalStatus",
  "proposalRevision",
  "relationStatus",
  "relationRevision",
  "providerLinked",
  "rationaleCodes",
  "rejectionConditions",
  "pending",
  "posted",
  "actions",
  "blockers",
  "relation",
];
/** An agent's candidate: the same facts, no action and no plan payload. */
const AGENT_CANDIDATE_KEYS = CANDIDATE_KEYS.filter(
  (key) => !(CARD_PURCHASE_REVIEW_AFFORDANCES as readonly string[]).includes(key),
);
const CANDIDATE_SIDE_KEYS = ["ref", "eventId", "revision", "state", "displayedAmount", "usageDate"];
const RELATION_KEYS = ["relationKind", "fromRef", "toRef", "validFrom", "validTo", "evidenceRefs"];

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
/**
 * Exactly these fields: a figure the contract does not name (a combined
 * total, a statement-versus-purchases difference) is refused, not ignored.
 */
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const text = (value: unknown): value is string => typeof value === "string";
const nullableText = (value: unknown) => value === null || text(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const member =
  (choices: readonly string[]) =>
  (value: unknown): boolean =>
    text(value) && choices.includes(value);
const list = (value: unknown, bound: number): value is unknown[] =>
  Array.isArray(value) && value.length <= bound;
const period = (value: unknown) => text(value) && PERIOD.test(value);
const nullableQuantity = (value: unknown) => value === null || validQuantity(value);

/**
 * Per source and reason, each pair once and never empty; the counts add up to
 * the total when `complete` and to less when not, never to more.
 */
function validUnrecognizedReasons(value: unknown, total: number): boolean {
  if (!record(value) || !exactKeys(value, UNRECOGNIZED_REASONS_KEYS)) return false;
  const { complete, counts } = value;
  if (
    typeof complete !== "boolean" ||
    !list(counts, CARD_PURCHASE_SOURCES.length * CARD_USAGE_UNRECOGNIZED_REASONS.length)
  )
    return false;
  const seen = new Set<string>();
  let sum = 0;
  for (const entry of counts) {
    if (
      !record(entry) ||
      !exactKeys(entry, UNRECOGNIZED_COUNT_KEYS) ||
      !member(CARD_PURCHASE_SOURCES)(entry.sourceId) ||
      !member(CARD_USAGE_UNRECOGNIZED_REASONS)(entry.reasonCode) ||
      !count(entry.rows) ||
      entry.rows === 0
    )
      return false;
    const pair = `${String(entry.sourceId)}\u0000${String(entry.reasonCode)}`;
    if (seen.has(pair)) return false;
    seen.add(pair);
    sum += entry.rows;
  }
  return complete ? sum === total : sum < total;
}

function validSourceRow(value: unknown): boolean {
  return (
    record(value) &&
    member(["posted", "pending"])(value.role) &&
    validSourceFactRef(value.ref) &&
    nullableText(value.usageDate) &&
    nullableText(value.counterparty) &&
    typeof value.current === "boolean" &&
    nullableText(value.rawLocator)
  );
}

function validStatement(value: unknown): boolean {
  if (!record(value)) return false;
  if (value.status === "unlinked")
    return (
      exactKeys(value, ["status", "reasonCode"]) &&
      member(CARD_PURCHASE_STATEMENT_REASONS)(value.reasonCode)
    );
  return (
    value.status === "linked" &&
    exactKeys(value, ["status", "ref", "period", "paymentDate", "providerTotal"]) &&
    validSourceFactRef(value.ref) &&
    period(value.period) &&
    validTemporalValue(value.paymentDate) &&
    validQuantity(value.providerTotal)
  );
}

function validSettlement(value: unknown): boolean {
  if (value === null) return true;
  if (
    !record(value) ||
    !exactKeys(value, [
      "proposalId",
      "reviewStatus",
      "decisionRevisionId",
      "settlementEventId",
      "allocationId",
      "bankDebit",
    ]) ||
    !text(value.proposalId) ||
    !member(["proposed", "accepted", "rejected", "withdrawn"])(value.reviewStatus) ||
    ![value.decisionRevisionId, value.settlementEventId, value.allocationId].every(nullableText)
  )
    return false;
  // Only an accepted review carries its settlement event, allocation and bank
  // debit; every decided review names its decision, a proposed one none.
  const accepted = value.reviewStatus === "accepted";
  if (
    (value.reviewStatus === "proposed") !== (value.decisionRevisionId === null) ||
    accepted !== (value.settlementEventId !== null) ||
    accepted !== (value.allocationId !== null) ||
    accepted !== (value.bankDebit !== null)
  )
    return false;
  const debit = value.bankDebit;
  return (
    debit === null ||
    (record(debit) &&
      exactKeys(debit, ["ref", "sourceId", "amount", "occurred"]) &&
      validSourceFactRef(debit.ref) &&
      text(debit.sourceId) &&
      validQuantity(debit.amount) &&
      validTemporalValue(debit.occurred))
  );
}

function validHistoryEntry(value: unknown): boolean {
  return (
    record(value) &&
    count(value.revision) &&
    value.revision > 0 &&
    member(CARD_PURCHASE_ACTIONS)(value.action) &&
    member(EVENT_STATES)(value.state) &&
    (value.unknownReason === null || member(UNKNOWN_STATE_REASONS)(value.unknownReason)) &&
    text(value.decisionRevisionId) &&
    text(value.createdAt)
  );
}

function validCandidateSide(value: unknown): boolean {
  if (!record(value) || !exactKeys(value, CANDIDATE_SIDE_KEYS)) return false;
  // A side names its live event with that event's revision and state, or none of them.
  const held = value.eventId !== null;
  return (
    validSourceFactRef(value.ref) &&
    (held ? text(value.eventId) && EVENT_ID.test(value.eventId) : true) &&
    (held ? count(value.revision) && value.revision > 0 : value.revision === null) &&
    (held ? member(EVENT_STATES)(value.state) : value.state === null) &&
    nullableQuantity(value.displayedAmount) &&
    (value.usageDate === null || validLocalDateText(value.usageDate))
  );
}

const distinct = (value: readonly unknown[]): boolean => new Set(value).size === value.length;

/** Every fact of a candidate: what the operator's page and an agent both read. */
function validCandidateFacts(value: Record<string, unknown>): boolean {
  return (
    text(value.proposalId) &&
    member(PROPOSAL_STATUSES)(value.proposalStatus) &&
    count(value.proposalRevision) &&
    (value.relationStatus === null ||
      member(["proposed", "accepted", "rejected", "released"])(value.relationStatus)) &&
    count(value.relationRevision) &&
    typeof value.providerLinked === "boolean" &&
    list(value.rationaleCodes, RATIONALE_CODES.length) &&
    value.rationaleCodes.every(member(RATIONALE_CODES)) &&
    list(value.rejectionConditions, REJECTION_CONDITION_CODES.length) &&
    value.rejectionConditions.every(member(REJECTION_CONDITION_CODES)) &&
    validCandidateSide(value.pending) &&
    validCandidateSide(value.posted) &&
    list(value.blockers, PENDING_POSTED_BLOCKERS.length) &&
    value.blockers.every(member(PENDING_POSTED_BLOCKERS)) &&
    distinct(value.blockers)
  );
}

/**
 * An agent's candidate: exactly the facts, so a response that hands an agent
 * an action or a plan payload is refused.
 */
function validAgentCandidate(value: unknown): boolean {
  return record(value) && exactKeys(value, AGENT_CANDIDATE_KEYS) && validCandidateFacts(value);
}

function validCandidate(value: unknown): boolean {
  if (!record(value) || !exactKeys(value, CANDIDATE_KEYS)) return false;
  const relation = value.relation;
  if (
    !validCandidateFacts(value) ||
    !text(value.proposalId) ||
    !list(value.actions, PENDING_POSTED_ACTIONS.length) ||
    !value.actions.every(member(PENDING_POSTED_ACTIONS)) ||
    !distinct(value.actions) ||
    !record(relation) ||
    !exactKeys(relation, RELATION_KEYS) ||
    relation.relationKind !== PENDING_POSTED_RELATION_KIND ||
    relation.validFrom !== null ||
    relation.validTo !== null ||
    !list(relation.evidenceRefs, 3) ||
    !relation.evidenceRefs.every(text)
  )
    return false;
  // The payload a review plans is exactly the one the proposal's targets give:
  // a client never builds the relation ends or the evidence itself.
  const pending = value.pending as { ref: Parameters<typeof pendingPostedRelation>[1] };
  const posted = value.posted as { ref: Parameters<typeof pendingPostedRelation>[2] };
  const expected = pendingPostedRelation(value.proposalId, pending.ref, posted.ref);
  const evidence: readonly unknown[] = relation.evidenceRefs;
  return (
    expected !== null &&
    relation.fromRef === expected.fromRef &&
    relation.toRef === expected.toRef &&
    evidence.length === expected.evidenceRefs.length &&
    expected.evidenceRefs.every((ref, index) => evidence[index] === ref)
  );
}

function validItem(value: unknown, candidate: (value: unknown) => boolean): boolean {
  if (!record(value) || !exactKeys(value, ITEM_KEYS)) return false;
  const unknown = value.state === "unknown";
  return (
    text(value.eventId) &&
    EVENT_ID.test(value.eventId) &&
    count(value.revision) &&
    value.revision > 0 &&
    member(["purchase", "refund"])(value.kind) &&
    member(EVENT_STATES)(value.state) &&
    (unknown ? member(UNKNOWN_STATE_REASONS)(value.unknownReason) : value.unknownReason === null) &&
    member(CARD_PURCHASE_SOURCES)(value.sourceId) &&
    text(value.accountId) &&
    validLocalDateText(value.usageDate) &&
    (value.statementPeriod === null || period(value.statementPeriod)) &&
    // An unresolved event has no live leg, so it has no amount to add.
    (unknown ? value.amount === null : validQuantity(value.amount)) &&
    nullableQuantity(value.lastKnownAmount) &&
    list(value.sourceRows, 10) &&
    value.sourceRows.every(validSourceRow) &&
    validStatement(value.statement) &&
    validSettlement(value.settlement) &&
    // A settlement is reached only through a linked statement.
    (value.settlement === null ||
      (record(value.statement) && value.statement.status === "linked")) &&
    list(value.history, CARD_PURCHASE_HISTORY_LIMIT) &&
    value.history.every(validHistoryEntry) &&
    typeof value.historyTruncated === "boolean" &&
    list(value.candidates, CARD_PURCHASE_CANDIDATE_LIMIT) &&
    value.candidates.every(candidate) &&
    list(value.explanationRefs, 100) &&
    value.explanationRefs.every(text)
  );
}

/** Validate the wire shape only. Financial figures are never recalculated by a client. */
export function validCardPurchasePage(value: unknown): value is CardPurchasePage {
  return validPage(value, validCandidate);
}

/**
 * The `data` of `kogane.purchases.explain`: the same page, whose candidates
 * carry every fact and neither `actions` nor `relation`.
 */
export function validAgentCardPurchasePage(value: unknown): value is AgentCardPurchasePage {
  return validPage(value, validAgentCandidate);
}

/**
 * The uses only a mail reports (ADR 0159): a yen subtotal of their own, and a
 * closed reason on each one that is not in it.
 */
function validNotices(value: unknown): boolean {
  if (value === null) return true;
  if (
    !record(value) ||
    !exactKeys(value, NOTICES_KEYS) ||
    !list(value.items, CARD_USE_NOTICE_LIST_MAX) ||
    !count(value.count) ||
    !record(value.subtotal) ||
    !exactKeys(value.subtotal, ["count", "amount"]) ||
    !record(value.hidden) ||
    !exactKeys(value.hidden, NOTICES_HIDDEN_KEYS)
  )
    return false;
  const { items, subtotal, hidden } = value;
  return (
    items.length === Math.min(value.count, CARD_USE_NOTICE_LIST_MAX) &&
    list(value.issuers, SHOWN_NOTICE_ISSUERS.length) &&
    value.issuers.every(member(SHOWN_NOTICE_ISSUERS)) &&
    validLocalDateText(value.since) &&
    count(subtotal.count) &&
    subtotal.count <= value.count &&
    validQuantity(subtotal.amount) &&
    subtotal.amount.unitRef === "JPY" &&
    NOTICES_HIDDEN_KEYS.every((key) => count(hidden[key])) &&
    items.every(
      (item) =>
        record(item) &&
        exactKeys(item, NOTICE_KEYS) &&
        text(item.noticeId) &&
        NOTICE_ID.test(item.noticeId) &&
        count(item.artifactId) &&
        member(SHOWN_NOTICE_ISSUERS)(item.sourceId) &&
        nullableText(item.accountId) &&
        text(item.cardName) &&
        validLocalDateText(item.usageDate) &&
        validInstantText(item.usedAt) &&
        nullableText(item.counterparty) &&
        validQuantity(item.amount) &&
        validInstantText(item.receivedAt) &&
        (item.outsideSubtotal === null ||
          member(NOTICE_OUTSIDE_SUBTOTAL_REASONS)(item.outsideSubtotal)),
    )
  );
}

function validPage(value: unknown, candidate: (value: unknown) => boolean): boolean {
  if (
    !record(value) ||
    !list(value.items, CARD_PURCHASE_PAGE_LIMIT) ||
    !(value.nextOffset === null || count(value.nextOffset)) ||
    !record(value.summary) ||
    !exactKeys(value.summary, SUMMARY_KEYS) ||
    !record(value.coverage) ||
    !exactKeys(value.coverage, COVERAGE_KEYS)
  )
    return false;
  const { summary, coverage } = value;
  return (
    // Per unit, states apart: a unit that carries any other field (a combined
    // total, a difference) is refused.
    list(summary.units, 100) &&
    summary.units.every(
      (unit) =>
        record(unit) &&
        exactKeys(unit, UNIT_KEYS) &&
        text(unit.unitRef) &&
        [unit.captured, unit.authorized, unit.capturedRefunds, unit.authorizedRefunds].every(
          validQuantity,
        ),
    ) &&
    count(summary.unresolved) &&
    count(summary.events) &&
    list(summary.statementTotals, CARD_PURCHASE_STATEMENT_TOTALS_LIMIT) &&
    summary.statementTotals.every(
      (entry) =>
        record(entry) &&
        exactKeys(entry, STATEMENT_TOTAL_KEYS) &&
        member(CARD_PURCHASE_SOURCES)(entry.sourceId) &&
        text(entry.accountId) &&
        period(entry.period) &&
        validSourceFactRef(entry.ref) &&
        validQuantity(entry.total),
    ) &&
    summary.settlementAddsPurchaseExpense === false &&
    validNotices(value.notices) &&
    coverage.scope === "card-purchase-recognition" &&
    coverage.completeTransactionHistory === false &&
    list(coverage.unsupportedShapes, CARD_USAGE_EXCLUSIONS.length) &&
    coverage.unsupportedShapes.every(member(CARD_USAGE_EXCLUSIONS)) &&
    count(coverage.unrecognizedCurrentRows) &&
    validUnrecognizedReasons(coverage.unrecognizedReasons, coverage.unrecognizedCurrentRows) &&
    coverage.refundsAllocated === false &&
    coverage.limit === CARD_PURCHASE_PAGE_LIMIT &&
    value.items.every((item) => validItem(item, candidate))
  );
}
