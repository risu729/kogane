// The wire shape of `GET /api/v2/reconstructed-state` and of the agent tool
// `kogane.reconstructed-state.read` (docs/reconstructed-state.md, ADR 0058).
// Shape only: the client recalculates nothing. Every object has exactly the
// fields the query returns, so an answer that carries a figure the contract
// does not name (an adjustment, a total, a net worth) is refused rather than
// displayed; every status, reason and disposition is a closed code; and an
// answer without a reconstruction must say why (`economic_guard_missing`).
//
// The status and reason lists are restated here rather than imported from
// `packages/application`, whose query module carries the selector's SQL: the
// client bundle reads the HTTP contract, never a query builder. A test pins
// both lists to the query's own (apps/web/test/reconstructed-state-contract.test.ts).
import { RESULT_PARTITIONS } from "../../domain/src/calculation.ts";
import { SIGN_MEANINGS } from "../../domain/src/metrics.ts";
import {
  IDENTITY_CHANGE_REASONS,
  INCONSISTENCY_REASONS,
  KNOWLEDGE_COVERAGE_REASONS,
  KNOWLEDGE_COVERAGE_STATUSES,
  CUT_STANDINGS,
  UNLOGGED_REASONS,
  UNSUPPORTED_REASONS,
} from "../../domain/src/knowledge-selector.ts";
import { LISTED_ROWS_REASONS } from "../../domain/src/listed-rows.ts";
import { ADAPTER_NOTES } from "../../domain/src/reconstruction-adapter.ts";
import {
  EXPLANATION_STATUSES,
  FAMILY_COVERAGE_STATUSES,
  IGNORED_DISPOSITIONS,
  LEG_DISPOSITIONS,
  NOT_COMPARABLE_REASONS,
  RECONSTRUCTED_STATE_SCHEMA,
  RECONSTRUCTION_GAPS,
  RECONSTRUCTION_ZONE,
  UNAVAILABLE_REASONS as FOLD_UNAVAILABLE_REASONS,
} from "../../domain/src/reconstruction.ts";
import { validInstantText, validLocalDateText } from "../../domain/src/time.ts";
import {
  isZeroDecimal,
  type Quantity,
  subtractQuantities,
  sumQuantities,
  validQuantity,
} from "../../domain/src/values.ts";

export const RECONSTRUCTED_STATE_QUERY_SCHEMA = "reconstructed-state-query-v5";
/** `RECONSTRUCTION_ACCOUNTS_MAX` of the query: the most accounts one scope names (ADR 0116). */
export const RECONSTRUCTED_STATE_WIRE_ACCOUNTS_MAX = 20;
/** `RECONSTRUCTED_STATE_BASES` of the query. */
export const RECONSTRUCTED_STATE_WIRE_BASES = ["cash", "trade-date"] as const;
/** `RECONSTRUCTED_STATE_STATUSES` of the query, in precedence order. */
export const RECONSTRUCTED_STATE_WIRE_STATUSES = [
  "unavailable",
  "indeterminate",
  "needs_review",
  "incomplete",
  "complete",
] as const;
/** `RECONSTRUCTED_STATE_REASONS` of the query, in its order. */
export const RECONSTRUCTED_STATE_WIRE_REASONS = [
  "economic_guard_missing",
  "no_reported_container",
  "log_empty",
  "cut_before_log_start",
  "knowledge_unlogged",
  "snapshot_boundary_unknown",
  "identity_changed",
  "claim_conflict",
  "alias_conflict",
  "revision_chain_inconsistent",
  "writer_unsupported",
  "revision_left_out",
  "no_start_snapshot",
  "start_metric_not_stock",
  "start_sign_unknown",
  "start_ambiguous_metrics",
  "start_ambiguous_positions",
  "start_value_not_exact",
  "instrument_not_identified",
  "leg_value_not_exact",
  "leg_sign_unknown",
  "event_time_unknown",
  "own_transfer_held",
  "leg_subject_unrecognized",
  "leg_effect_unknown",
  "family_not_evented",
  "history_coverage_unknown",
  "history_gap",
  "nothing_to_reconstruct",
  "positions_not_folded",
  "balances_not_folded",
] as const;
/** The reasons that decide each status, by precedence (the query's own groups). */
export const RECONSTRUCTED_STATE_STATUS_GROUPS = {
  unavailable: ["economic_guard_missing", "no_reported_container"],
  indeterminate: [
    "log_empty",
    "cut_before_log_start",
    "knowledge_unlogged",
    "snapshot_boundary_unknown",
  ],
  needs_review: [
    "identity_changed",
    "claim_conflict",
    "alias_conflict",
    "revision_chain_inconsistent",
    "writer_unsupported",
    "revision_left_out",
  ],
} as const;

/**
 * The status the query derives from its reasons, or null when the reasons
 * are not in the query's order (each once) and so cannot be its answer.
 */
export function statusOfReasons(reasons: readonly string[]): string | null {
  const order = reasons.map((reason) =>
    (RECONSTRUCTED_STATE_WIRE_REASONS as readonly string[]).indexOf(reason),
  );
  if (order.some((index, at) => index < 0 || (at > 0 && index <= order[at - 1]!))) return null;
  if (reasons.length === 0) return "complete";
  for (const [status, group] of Object.entries(RECONSTRUCTED_STATE_STATUS_GROUPS))
    if ((group as readonly string[]).includes(reasons[0]!)) return status;
  return "incomplete";
}

/** `LATE_UNAVAILABLE_REASONS` of the query. */
export const RECONSTRUCTED_STATE_LATE_UNAVAILABLE = [
  "no_end_capture",
  "end_captures_differ",
  "baseline_after_cut",
] as const;

const BOUND = 20_000;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
/** Exactly these fields: a figure the contract does not name is refused, not ignored. */
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 4096;
const nullableText = (value: unknown): boolean => value === null || text(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const bool = (value: unknown): boolean => typeof value === "boolean";
const member =
  (choices: readonly string[]) =>
  (value: unknown): boolean =>
    typeof value === "string" && choices.includes(value);
const list = <T>(value: unknown, each: (entry: unknown) => boolean): value is T[] =>
  Array.isArray(value) && value.length <= BOUND && value.every(each);
const digest = (value: unknown): boolean =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const date = (value: unknown): boolean => validLocalDateText(value);
const instant = (value: unknown): boolean => validInstantText(value);

const resolvedCut = (value: unknown): boolean =>
  record(value) &&
  exactKeys(value, ["coreEpoch", "commitSeq"]) &&
  text(value.coreEpoch) &&
  count(value.commitSeq);
const knowledgeCut = (value: unknown): boolean =>
  resolvedCut(value) ||
  (record(value) &&
    exactKeys(value, ["coreEpoch", "instant"]) &&
    text(value.coreEpoch) &&
    instant(value.instant));

function validCut(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, ["requested", "resolved", "knownAt"]) &&
    knowledgeCut(value.requested) &&
    resolvedCut(value.resolved) &&
    (value.knownAt === null || instant(value.knownAt))
  );
}

const revisionRef = (value: Record<string, unknown>): boolean =>
  text(value.eventId) && count(value.revision);

function validKnowledge(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, [
      "setVersion",
      "coverage",
      "revisions",
      "unlogged",
      "inconsistent",
      "identityChanged",
      "conflicts",
      "unsupported",
      "adapterNotes",
    ]) &&
    digest(value.setVersion) &&
    record(value.coverage) &&
    exactKeys(value.coverage, ["status", "reasons", "logStart"]) &&
    member(KNOWLEDGE_COVERAGE_STATUSES)(value.coverage.status) &&
    list(value.coverage.reasons, member(KNOWLEDGE_COVERAGE_REASONS)) &&
    (value.coverage.logStart === null ||
      (record(value.coverage.logStart) &&
        exactKeys(value.coverage.logStart, ["commitSeq", "knownAt"]) &&
        count(value.coverage.logStart.commitSeq) &&
        instant(value.coverage.logStart.knownAt))) &&
    count(value.revisions) &&
    list(
      value.unlogged,
      (entry) =>
        record(entry) &&
        exactKeys(entry, ["eventId", "revision", "reasonCode"]) &&
        revisionRef(entry) &&
        member(UNLOGGED_REASONS)(entry.reasonCode),
    ) &&
    list(
      value.inconsistent,
      (entry) =>
        record(entry) &&
        exactKeys(entry, ["eventId", "reasonCode"]) &&
        text(entry.eventId) &&
        member(INCONSISTENCY_REASONS)(entry.reasonCode),
    ) &&
    list(
      value.identityChanged,
      (entry) =>
        record(entry) &&
        exactKeys(entry, ["eventId", "revision", "reasons"]) &&
        revisionRef(entry) &&
        list(entry.reasons, member(IDENTITY_CHANGE_REASONS)),
    ) &&
    list(
      value.conflicts,
      (entry) =>
        record(entry) &&
        exactKeys(entry, ["dimension", "book", "ref", "holders"]) &&
        member(["key", "alias"])(entry.dimension) &&
        text(entry.book) &&
        text(entry.ref) &&
        list(entry.holders, text),
    ) &&
    list(
      value.unsupported,
      (entry) =>
        record(entry) &&
        exactKeys(entry, ["eventId", "revision", "reasonCode"]) &&
        revisionRef(entry) &&
        member(UNSUPPORTED_REASONS)(entry.reasonCode),
    ) &&
    list(
      value.adapterNotes,
      (entry) =>
        record(entry) &&
        exactKeys(entry, ["ref", "code"]) &&
        text(entry.ref) &&
        member(ADAPTER_NOTES)(entry.code),
    )
  );
}

const side = (value: unknown): boolean =>
  record(value) &&
  exactKeys(value, ["date", "contextId"]) &&
  date(value.date) &&
  digest(value.contextId);

function validStart(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, [
      "ref",
      "snapshotRef",
      "capturedAt",
      "metricId",
      "signMeaning",
      "reported",
      "oriented",
    ]) &&
    text(value.ref) &&
    text(value.snapshotRef) &&
    instant(value.capturedAt) &&
    nullableText(value.metricId) &&
    (value.signMeaning === null || member(SIGN_MEANINGS)(value.signMeaning)) &&
    validQuantity(value.reported) &&
    validQuantity(value.oriented)
  );
}

const totalRefs = (value: unknown): boolean =>
  record(value) &&
  exactKeys(value, ["total", "refs"]) &&
  validQuantity(value.total) &&
  list(value.refs, text);
const componentKeys = ["count", "total", "refs"];
const component = (value: unknown, extra: string[] = []): boolean =>
  record(value) &&
  exactKeys(value, [...componentKeys, ...extra]) &&
  count(value.count) &&
  validQuantity(value.total) &&
  list(value.refs, text) &&
  extra.every((key) => count(value[key]));

/** A quantity `validQuantity` accepted: whether it is an exact zero, an exact non-zero, or not exact. */
function exactValue(value: Quantity): "zero" | "non-zero" | null {
  if (value.value.status !== "exact") return null;
  return isZeroDecimal(value.value.value) ? "zero" : "non-zero";
}

/**
 * The explanation as the fold derives it (reconstruction.ts, step 7): a status
 * that compares (`reconciled`, the two boundary statuses, an unexplained
 * difference) has no reason code, a complete cell with no gap, the reported
 * end and an exact remainder, zero exactly when the status says it matches
 * without the boundary candidates; a status that does not compare names its
 * reason. So a difference can never be shown as matched, nor an unexplained
 * one as anything but a non-zero figure.
 */
function validExplanation(value: unknown, cell: { gaps: unknown; partition: unknown }): boolean {
  if (!(
    record(value) &&
    exactKeys(value, [
      "status",
      "reasonCode",
      "reported",
      "remainder",
      "lateRecorded",
      "pendingShownApart",
      "sameDayBoundary",
    ]) &&
    member(EXPLANATION_STATUSES)(value.status) &&
    (value.reasonCode === null ||
      member([...NOT_COMPARABLE_REASONS, ...FOLD_UNAVAILABLE_REASONS])(value.reasonCode)) &&
    (value.reported === null || validStart(value.reported)) &&
    validQuantity(value.remainder) &&
    (value.lateRecorded === null || totalRefs(value.lateRecorded)) &&
    totalRefs(value.pendingShownApart) &&
    totalRefs(value.sameDayBoundary)
  ))
    return false;
  switch (value.status) {
    case "not_comparable":
      return member(NOT_COMPARABLE_REASONS)(value.reasonCode);
    case "unavailable":
      return member(FOLD_UNAVAILABLE_REASONS)(value.reasonCode);
    default: {
      const remainder = exactValue(value.remainder as Quantity);
      const compared =
        value.reasonCode === null &&
        value.reported !== null &&
        Array.isArray(cell.gaps) &&
        cell.gaps.length === 0 &&
        cell.partition === "complete" &&
        remainder !== null;
      if (!compared) return false;
      if (value.status === "reconciled" || value.status === "consistent_with_boundary_exclusion")
        return remainder === "zero";
      if (value.status === "difference_unexplained") return remainder === "non-zero";
      return true;
    }
  }
}

const windowBound = (value: unknown): boolean =>
  record(value) &&
  ((exactKeys(value, ["kind", "capturedAt"]) &&
    value.kind === "capture" &&
    instant(value.capturedAt)) ||
    (exactKeys(value, ["kind", "date"]) && value.kind === "end-of-date" && date(value.date)));

function validCell(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, [
      "accountId",
      "measure",
      "unitRef",
      "unidentifiedRef",
      "orientation",
      "window",
      "start",
      "reconstructed",
      "applied",
      "pending",
      "boundary",
      "ignored",
      "unknown",
      "gaps",
      "partition",
      "needsReview",
      "explanation",
    ]) &&
    text(value.accountId) &&
    member(["balance", "position", "flow-only"])(value.measure) &&
    nullableText(value.unitRef) &&
    nullableText(value.unidentifiedRef) &&
    value.orientation === "asset-positive" &&
    record(value.window) &&
    exactKeys(value.window, ["from", "to"]) &&
    windowBound(value.window.from) &&
    windowBound(value.window.to) &&
    (value.start === null || validStart(value.start)) &&
    validQuantity(value.reconstructed) &&
    component(value.applied) &&
    component(value.pending) &&
    component(value.boundary, ["atStart", "atEnd"]) &&
    record(value.ignored) &&
    exactKeys(value.ignored, IGNORED_DISPOSITIONS) &&
    IGNORED_DISPOSITIONS.every((key) => count((value.ignored as Record<string, unknown>)[key])) &&
    record(value.unknown) &&
    exactKeys(value.unknown, ["count", "refs"]) &&
    count(value.unknown.count) &&
    list(value.unknown.refs, text) &&
    list(value.gaps, member(RECONSTRUCTION_GAPS)) &&
    member(RESULT_PARTITIONS)(value.partition) &&
    bool(value.needsReview) &&
    validExplanation(value.explanation, { gaps: value.gaps, partition: value.partition })
  );
}

function validDisposition(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, [
      "ref",
      "eventId",
      "revision",
      "legIndex",
      "accountId",
      "unitRef",
      "disposition",
      "gap",
      "conflict",
    ]) &&
    text(value.ref) &&
    revisionRef(value) &&
    (value.legIndex === null || count(value.legIndex)) &&
    nullableText(value.accountId) &&
    nullableText(value.unitRef) &&
    member(LEG_DISPOSITIONS)(value.disposition) &&
    (value.gap === null || member(RECONSTRUCTION_GAPS)(value.gap)) &&
    (value.conflict === null || value.conflict === "duplicate_claim")
  );
}

/** The scope: one to 20 account ids, sorted, each once. */
function scope(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= RECONSTRUCTED_STATE_WIRE_ACCOUNTS_MAX &&
    value.every(text) &&
    value.every((entry, index) => index === 0 || (value[index - 1] as string) < entry)
  );
}

/**
 * The scope accounts' mapped sources: `[accountId, sourceId]` pairs, sorted by
 * account then source, each once.
 */
function accountSources(value: unknown): value is [string, string][] {
  return (
    list(
      value,
      (pair) => Array.isArray(pair) && pair.length === 2 && text(pair[0]) && text(pair[1]),
    ) &&
    (value as [string, string][]).every((pair, index, all) => {
      if (index === 0) return true;
      const before = all[index - 1]!;
      return before[0] < pair[0] || (before[0] === pair[0] && before[1] < pair[1]);
    })
  );
}

/** `[key, value]` pairs with each key once, in ascending order. */
function keyedPairs(value: unknown, each: (entry: unknown) => boolean): boolean {
  return (
    list<[string, unknown]>(
      value,
      (pair) => Array.isArray(pair) && pair.length === 2 && text(pair[0]) && each(pair[1]),
    ) && value.every((pair, index) => index === 0 || value[index - 1]![0] < pair[0])
  );
}

/** Two scopes name the same accounts in the same order. */
function sameScope(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function validReconstruction(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, [
      "schemaVersion",
      "basis",
      "knowledgeCut",
      "zone",
      "accounts",
      "cells",
      "dispositions",
      "netWorth",
      "manifest",
    ]) &&
    value.schemaVersion === RECONSTRUCTED_STATE_SCHEMA &&
    member(RECONSTRUCTED_STATE_WIRE_BASES)(value.basis) &&
    resolvedCut(value.knowledgeCut) &&
    value.zone === RECONSTRUCTION_ZONE &&
    list(
      value.accounts,
      (entry) =>
        record(entry) &&
        exactKeys(entry, [
          "accountId",
          "startContainer",
          "endContainer",
          "familyCoverage",
          "cells",
        ]) &&
        text(entry.accountId) &&
        bool(entry.startContainer) &&
        bool(entry.endContainer) &&
        member([...FAMILY_COVERAGE_STATUSES, "not-declared"])(entry.familyCoverage) &&
        count(entry.cells),
    ) &&
    list(value.cells, validCell) &&
    list(value.dispositions, validDisposition) &&
    // Nothing is totalled across accounts.
    value.netWorth === "not-computed" &&
    record(value.manifest) &&
    value.manifest.schemaVersion === RECONSTRUCTED_STATE_SCHEMA
  );
}

function validLate(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, ["baselineCut", "cut", "entered", "left"]) &&
    resolvedCut(value.baselineCut) &&
    resolvedCut(value.cut) &&
    list(value.entered, text) &&
    list(value.left, text)
  );
}

function validManifest(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, [
      "schemaVersion",
      "selectorRelease",
      "adapterRelease",
      "engineRelease",
      "foldPolicy",
      "accounts",
      "range",
      "basis",
      "cut",
      "setVersion",
      "baseline",
      "identity",
      "aliasRuleVersions",
      "coverageProducer",
      "snapshots",
      "accountSources",
      "instrumentUnits",
      "tradeDateLeads",
      "listedRowsRelease",
      "listedRows",
      "innerManifestDigest",
    ]) &&
    value.schemaVersion === RECONSTRUCTED_STATE_QUERY_SCHEMA &&
    text(value.selectorRelease) &&
    text(value.adapterRelease) &&
    text(value.engineRelease) &&
    text(value.foldPolicy) &&
    scope(value.accounts) &&
    record(value.range) &&
    exactKeys(value.range, ["from", "to"]) &&
    member(RECONSTRUCTED_STATE_WIRE_BASES)(value.basis) &&
    validCut(value.cut) &&
    digest(value.setVersion) &&
    (value.baseline === null ||
      (record(value.baseline) &&
        exactKeys(value.baseline, ["cut", "setVersion"]) &&
        resolvedCut(value.baseline.cut) &&
        digest(value.baseline.setVersion))) &&
    record(value.identity) &&
    exactKeys(value.identity, ["epoch", "pins"]) &&
    text(value.identity.epoch) &&
    list(
      value.identity.pins,
      (pin) =>
        Array.isArray(pin) && pin.length === 3 && text(pin[0]) && text(pin[1]) && count(pin[2]),
    ) &&
    list(value.aliasRuleVersions, text) &&
    text(value.coverageProducer) &&
    record(value.snapshots) &&
    exactKeys(value.snapshots, ["startContextId", "endContextId"]) &&
    digest(value.snapshots.startContextId) &&
    digest(value.snapshots.endContextId) &&
    accountSources(value.accountSources) &&
    keyedPairs(value.instrumentUnits, text) &&
    keyedPairs(value.tradeDateLeads, count) &&
    (value.basis !== "cash" ||
      ((value.instrumentUnits as unknown[]).length === 0 &&
        (value.tradeDateLeads as unknown[]).length === 0)) &&
    text(value.listedRowsRelease) &&
    list(
      value.listedRows,
      (pin) =>
        Array.isArray(pin) &&
        pin.length === 4 &&
        text(pin[0]) &&
        text(pin[1]) &&
        list(pin[2], count) &&
        list(pin[3], count),
    ) &&
    digest(value.innerManifestDigest)
  );
}

const listedBalance = (value: unknown): value is { amount: Quantity } =>
  record(value) &&
  exactKeys(value, ["ref", "snapshotRef", "capturedAt", "amount"]) &&
  text(value.ref) &&
  text(value.snapshotRef) &&
  instant(value.capturedAt) &&
  validQuantity(value.amount);
const listedTotal = (value: unknown): value is { count: number; total: Quantity } =>
  record(value) &&
  exactKeys(value, ["count", "total"]) &&
  count(value.count) &&
  validQuantity(value.total);
const sameQuantity = (left: ReturnType<typeof sumQuantities>, right: Quantity): boolean => {
  const difference = left.ok ? subtractQuantities(left.quantity, right) : left;
  return difference.ok && exactValue(difference.quantity) === "zero";
};

/**
 * One change split by the bank's list: a split or a closed reason, never
 * both. The figures are the split's own: the change is end minus start, each
 * total is the sum of its rows, and the remainder is what they leave.
 */
function validListedChange(value: unknown): boolean {
  if (!(
    record(value) &&
    exactKeys(value, ["accountId", "unitRef", "reason", "start", "end", "split"]) &&
    text(value.accountId) &&
    text(value.unitRef) &&
    (value.reason === null || member(LISTED_ROWS_REASONS)(value.reason)) &&
    (value.start === null || listedBalance(value.start)) &&
    (value.end === null || listedBalance(value.end)) &&
    (value.reason === null) === (value.split !== null) &&
    (value.reason !== "bank_not_supported" || (value.start === null && value.end === null)) &&
    (value.reason !== "start_balance_missing" || value.start === null) &&
    (value.reason !== "end_balance_missing" || value.end === null)
  ))
    return false;
  const { split, start, end, unitRef } = value;
  if (split === null) return true;
  if (!(
    record(split) &&
    exactKeys(split, ["change", "recorded", "unrecorded", "remainder", "rows"]) &&
    start !== null &&
    end !== null &&
    validQuantity(split.change) &&
    listedTotal(split.recorded) &&
    listedTotal(split.unrecorded) &&
    validQuantity(split.remainder) &&
    list<{ amount: Quantity; events: string[] }>(
      split.rows,
      (row) =>
        record(row) &&
        exactKeys(row, ["ref", "date", "amount", "description", "events"]) &&
        text(row.ref) &&
        date(row.date) &&
        validQuantity(row.amount) &&
        (row.description === null || typeof row.description === "string") &&
        list(row.events, text),
    )
  ))
    return false;
  const { recorded, unrecorded, change, remainder, rows } = split;
  const sums = (total: { count: number; total: Quantity }, claimed: boolean): boolean => {
    const own = rows.filter((row) => row.events.length > 0 === claimed);
    return (
      own.length === total.count &&
      sameQuantity(
        sumQuantities(
          unitRef as string,
          own.map((row) => row.amount),
        ),
        total.total,
      )
    );
  };
  return (
    sums(recorded, true) &&
    sums(unrecorded, false) &&
    sameQuantity(
      subtractQuantities(
        (end as { amount: Quantity }).amount,
        (start as { amount: Quantity }).amount,
      ),
      change,
    ) &&
    sameQuantity(
      sumQuantities(unitRef as string, [recorded.total, unrecorded.total, remainder]),
      change,
    )
  );
}

interface ListedCell {
  accountId: string;
  unitRef: string | null;
  start: { snapshotRef: string; reported: Quantity } | null;
  explanation: { reported: { snapshotRef: string; reported: Quantity } | null };
}
interface ListedEntry {
  accountId: string;
  unitRef: string;
  start: { snapshotRef: string; amount: Quantity } | null;
  end: { snapshotRef: string; amount: Quantity } | null;
  split: unknown;
}

/** One snapshot states one balance: where the fold used the same one, the figures are equal. */
const sameReported = (
  listed: ListedEntry["start"],
  folded: { snapshotRef: string; reported: Quantity } | null,
): boolean =>
  listed === null ||
  folded === null ||
  listed.snapshotRef !== folded.snapshotRef ||
  sameQuantity({ ok: true, quantity: listed.amount }, folded.reported);

/**
 * One entry per cell with a unit on the cash basis, in the cells' order; none
 * by trade date. Every split names the list parses it was read from.
 */
function listedChangesOfCells(value: Record<string, unknown>): boolean {
  const cells = (value.reconstruction as { cells: ListedCell[] }).cells;
  const pins = (value.manifest as { listedRows: [string, string, number[], number[]][] })
    .listedRows;
  const key = (accountId: string, unitRef: string) => JSON.stringify([accountId, unitRef]);
  const pinned = new Set(pins.map(([accountId, unitRef]) => key(accountId, unitRef)));
  const cellOf = new Map(
    cells.flatMap((cell) =>
      cell.unitRef === null ? [] : [[key(cell.accountId, cell.unitRef), cell] as const],
    ),
  );
  const wanted =
    value.basis === "cash"
      ? cells.flatMap((cell) => (cell.unitRef === null ? [] : [key(cell.accountId, cell.unitRef)]))
      : [];
  return (
    list<ListedEntry>(value.listedRows, validListedChange) &&
    sameScope(
      value.listedRows.map((entry) => key(entry.accountId, entry.unitRef)),
      wanted,
    ) &&
    pinned.size === pins.length &&
    [...pinned].every((pin) => wanted.includes(pin)) &&
    value.listedRows.every((entry) => {
      const cell = cellOf.get(key(entry.accountId, entry.unitRef))!;
      return (
        (entry.split === null || pinned.has(key(entry.accountId, entry.unitRef))) &&
        sameReported(entry.start, cell.start) &&
        sameReported(entry.end, cell.explanation.reported)
      );
    })
  );
}

/** The API body: `apiVersion` 2 and the query's answer, nothing else. */
export function validReconstructedState(value: unknown): boolean {
  if (!(
    record(value) &&
    exactKeys(value, [
      "apiVersion",
      "schemaVersion",
      "status",
      "reasons",
      "accounts",
      "range",
      "basis",
      "cut",
      "cutStanding",
      "knowledge",
      "reported",
      "reconstruction",
      "late",
      "lateUnavailable",
      "listedRows",
      "manifest",
      "contextId",
    ]) &&
    value.apiVersion === 2 &&
    value.schemaVersion === RECONSTRUCTED_STATE_QUERY_SCHEMA &&
    member(RECONSTRUCTED_STATE_WIRE_STATUSES)(value.status) &&
    list(value.reasons, member(RECONSTRUCTED_STATE_WIRE_REASONS)) &&
    scope(value.accounts) &&
    record(value.range) &&
    exactKeys(value.range, ["from", "to"]) &&
    date(value.range.from) &&
    date(value.range.to) &&
    member(RECONSTRUCTED_STATE_WIRE_BASES)(value.basis)
  ))
    return false;
  // Without CORE 0070 nothing is computed, and the answer says exactly that.
  if (value.reconstruction === null)
    return (
      value.status === "unavailable" &&
      value.reasons.length === 1 &&
      value.reasons[0] === "economic_guard_missing" &&
      [
        value.cut,
        value.cutStanding,
        value.knowledge,
        value.reported,
        value.late,
        value.lateUnavailable,
        value.listedRows,
        value.manifest,
        value.contextId,
      ].every((field) => field === null)
    );
  // The status is the one the query derives: the group of the first reason,
  // the reasons in the query's order, `complete` exactly when there is none.
  if (statusOfReasons(value.reasons as string[]) !== value.status) return false;
  // The missing guard computes nothing, so it never sits beside a reconstruction.
  if ((value.reasons as string[]).includes("economic_guard_missing")) return false;
  return (
    validCut(value.cut) &&
    member(CUT_STANDINGS)(value.cutStanding) &&
    validKnowledge(value.knowledge) &&
    record(value.reported) &&
    exactKeys(value.reported, ["start", "end", "positionsNotFolded", "balancesNotFolded"]) &&
    side(value.reported.start) &&
    side(value.reported.end) &&
    count(value.reported.positionsNotFolded) &&
    count(value.reported.balancesNotFolded) &&
    validReconstruction(value.reconstruction) &&
    (value.late === null || validLate(value.late)) &&
    (value.lateUnavailable === null ||
      member(RECONSTRUCTED_STATE_LATE_UNAVAILABLE)(value.lateUnavailable)) &&
    (value.late === null) !== (value.lateUnavailable === null) &&
    validManifest(value.manifest) &&
    listedChangesOfCells(value) &&
    digest(value.contextId) &&
    // The fold, the manifest and the answer name the same scope, every account listed.
    sameScope(
      (value.reconstruction as { accounts: { accountId: string }[] }).accounts.map(
        (entry) => entry.accountId,
      ),
      value.accounts,
    ) &&
    sameScope((value.manifest as { accounts: string[] }).accounts, value.accounts) &&
    // One answer has one basis: it folds the rows of that basis alone, and
    // says so exactly when it left rows of the other out.
    (value.reconstruction as { basis: string }).basis === value.basis &&
    (value.manifest as { basis: string }).basis === value.basis &&
    (value.reconstruction as { cells: { measure: string }[] }).cells.every(
      (cell) => cell.measure !== (value.basis === "cash" ? "position" : "balance"),
    ) &&
    (value.basis === "cash"
      ? value.reported.balancesNotFolded
      : value.reported.positionsNotFolded) === 0 &&
    (value.reported.positionsNotFolded as number) > 0 ===
      (value.reasons as string[]).includes("positions_not_folded") &&
    (value.reported.balancesNotFolded as number) > 0 ===
      (value.reasons as string[]).includes("balances_not_folded") &&
    // Every mapped source is a scope account's, and an account mapped to no
    // source is listed by no reported container.
    mappedWithinScope(
      (value.manifest as { accountSources: [string, string][] }).accountSources,
      value.accounts,
      (
        value.reconstruction as {
          accounts: { accountId: string; startContainer: boolean; endContainer: boolean }[];
        }
      ).accounts,
    )
  );
}

function mappedWithinScope(
  pairs: readonly [string, string][],
  scopeAccounts: readonly string[],
  folded: readonly { accountId: string; startContainer: boolean; endContainer: boolean }[],
): boolean {
  const mapped = new Set(pairs.map((pair) => pair[0]));
  return (
    [...mapped].every((account) => scopeAccounts.includes(account)) &&
    folded.every(
      (entry) => mapped.has(entry.accountId) || (!entry.startContainer && !entry.endContainer),
    )
  );
}
