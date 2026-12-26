// Reconstructed state of a scope of accounts (one to
// `RECONSTRUCTION_ACCOUNTS_MAX`) over one range: the balances on the cash basis,
// or the holdings on the trade-date basis (docs/reconstructed-state.md, ADR
// 0052, ADR 0058, ADR 0116 and ADR 0157). Read-only and computed per request;
// nothing is stored, nothing adopted, nothing written.
//
//   start, end   queryDatedState at the range's two dates, narrowed to the
//                scope (their context ids are pinned): one read per date,
//                however many accounts, without the count of the statements
//                before the payable window, which the fold never reads (so
//                the pinned ids record no count: ADR 0019, amendment of
//                2026-11-18);
//   knowledge    the knowledge selector over the whole scope at the asked cut
//                (default: the latest commit of the current core epoch), and
//                at the cut of the end capture for the late part: one load;
//   fold         the B adapter's `resolved-at-cut` input to one
//                `reconstructStateWithLate` with `reconstruction-fold-v2`,
//                its cells per (account, unit); nothing is added across
//                accounts;
//   listed rows  on the cash basis, each cell's reported change split by the
//                rows its bank newly listed (listed-rows.ts), beside the
//                fold and never part of it: no status, reason or figure of
//                the fold reads it.
//
// The answer says what it is before what it computed: `unavailable` (CORE
// 0070 is not applied, or no reported container lists an account of the scope),
// `indeterminate` (the log does not place what the scope needs, or a
// movement sits on a snapshot's boundary), `needs_review` (an identity
// changed, two holders of one claim, an inconsistent chain, a shape the fold
// cannot take), `incomplete` (a cell's gaps) or `complete`. Every reason is a
// closed code. `readReconstructedState` (reconstructed-state-read.ts) serves
// it to `GET /api/v2/reconstructed-state`, the agent tool
// `kogane.reconstructed-state.read` and the /reconstruction page (ADR 0058,
// amendment of 2026-10-09).
import { canonicalDigest } from "../../../domain/src/context.ts";
import { validKnowledgeCut, type KnowledgeCut } from "../../../domain/src/economic-contract.ts";
import {
  KNOWLEDGE_SELECTOR_RELEASE,
  selectAdopted,
  type AdoptedSelection,
  type CutStanding,
  type ResolvedCut,
  type SelectionScope,
} from "../../../domain/src/knowledge-selector.ts";
import {
  adaptedKnowledge,
  COVERAGE_PRODUCER_NONE,
  RECONSTRUCTION_ADAPTER_RELEASE,
  type AdapterNote,
} from "../../../domain/src/reconstruction-adapter.ts";
import {
  RECONSTRUCTION_ENGINE_RELEASE,
  RECONSTRUCTION_FOLD_V2,
  RECONSTRUCTION_GAPS,
  reconstructStateWithLate,
  type KnowledgeSelection,
  type LateExplanation,
  type ReconstructedState,
  type ReconstructionGap,
  type ReconstructionReportedBalance,
  type ReconstructionReportedPosition,
  type ReconstructionReportedSide,
} from "../../../domain/src/reconstruction.ts";
import { LISTED_ROWS_RELEASE } from "../../../domain/src/listed-rows.ts";
import { captureDate, type UncountedReportedState } from "../../../domain/src/reported-state.ts";
import { daysFromCivil, parseLocalDate, validInstantText } from "../../../domain/src/time.ts";
import { absentQuantity, decimalFromString, exactQuantity } from "../../../domain/src/values.ts";
import {
  ACCOUNTS_SOURCES_SQL,
  economicSelectorAvailable,
  loadSelectorRows,
  readSelectorMeta,
  resolveSelectorCut,
  selectorInput,
  type ResolvedSelectorCut,
  type SelectorMeta,
  type SelectorRows,
} from "../../../read-model/src/economic-selector.ts";
import type { SqlExecutor } from "../../../read-model/src/reader.ts";
import { queryDatedState } from "./dated-state.ts";
import {
  ListedRowsBudgetError,
  type ListedRowsChange,
  type ListedRowsPin,
  readListedRows,
} from "./listed-rows.ts";
import { LOT_INSTRUMENT_MAPPINGS_SQL } from "./lots-on-selection.ts";

export const RECONSTRUCTED_STATE_QUERY_SCHEMA = "reconstructed-state-query-v5";
/** The longest range asked about, in days. */
export const RECONSTRUCTION_RANGE_MAX_DAYS = 366;
/** The bases a request may name: balances by posting date, holdings by trade date. */
export const RECONSTRUCTED_STATE_BASES = ["cash", "trade-date"] as const;
export type ReconstructedStateBasis = (typeof RECONSTRUCTED_STATE_BASES)[number];
/**
 * How many days before its stated trade date a trade may already be in a
 * container's holdings, by parser (ADR 0157, "Holdings"). SBI's domestic
 * holdings move on the trade date. Its foreign holdings move when the order is
 * executed, and the trade date it states is a later business day in Japan: up
 * to three days later in production, more over a longer holiday. A container
 * not named here is folded but never compared. The manifest pins these pairs.
 */
const TRADE_DATE_LEAD_DAYS: ReadonlyMap<string, number> = new Map([
  ["sbi-domestic-cash-positions", 0],
  ["sbi-foreign-cash-positions", 7],
]);
/** The most accounts one scope names (ADR 0116). */
export const RECONSTRUCTION_ACCOUNTS_MAX = 20;

/**
 * Vpass reports that establish no cash-basis opening stock: credit capacity
 * and overlapping outstanding amounts, and the spending of a benefit period.
 */
const VPASS_REPORTS: ReadonlySet<string> = new Set([
  "vpass-credit-snapshot",
  "vpass-benefit-progress",
]);

const RECONSTRUCTED_STATE_INPUT_ERRORS = [
  "invalid_query",
  "range_too_long",
  "range_in_future",
  "basis_unsupported",
  "cut_in_future",
] as const;
export type ReconstructedStateInputErrorCode = (typeof RECONSTRUCTED_STATE_INPUT_ERRORS)[number];

export class ReconstructedStateInputError extends Error {
  readonly code: ReconstructedStateInputErrorCode;
  constructor(code: ReconstructedStateInputErrorCode) {
    super(code);
    this.name = "ReconstructedStateInputError";
    this.code = code;
  }
}

/**
 * A refusal of the fold or the selector: a programming error or a bound, never
 * a partial answer. Module-private: a caller recognises it by its `name` and
 * reads its `code` and `refs`.
 */
class ReconstructedStateRefusedError extends Error {
  readonly code: string;
  readonly refs: string[];
  constructor(code: string, refs: string[]) {
    super(code);
    this.name = "ReconstructedStateRefusedError";
    this.code = code;
    this.refs = refs;
  }
}

export interface ReconstructedStateInput {
  /**
   * The scope: one to `RECONSTRUCTION_ACCOUNTS_MAX` distinct resolved account
   * ids (`accounts.id`). The answer lists them sorted, so the order asked in
   * never changes it.
   */
  accounts: readonly string[];
  /** Start and end dates, civil days in Asia/Tokyo; `from` before `to`. */
  from: string;
  to: string;
  /** One of `RECONSTRUCTED_STATE_BASES`; anything else is refused. */
  basis: string;
  /** Null for the latest commit of the current core epoch. */
  cut: KnowledgeCut | null;
  /** The caller's clock (a UTC instant): only refuses future dates and cuts, and names an empty log's cut. */
  now: string;
}

export const RECONSTRUCTED_STATE_STATUSES = [
  "unavailable",
  "indeterminate",
  "needs_review",
  "incomplete",
  "complete",
] as const;
type ReconstructedStateStatus = (typeof RECONSTRUCTED_STATE_STATUSES)[number];

/** Closed reason codes, in order of the status they decide. */
const UNAVAILABLE_REASONS = ["economic_guard_missing", "no_reported_container"] as const;
const INDETERMINATE_REASONS = [
  "log_empty",
  "cut_before_log_start",
  "knowledge_unlogged",
  "snapshot_boundary_unknown",
] as const;
const REVIEW_REASONS = [
  "identity_changed",
  "claim_conflict",
  "alias_conflict",
  "revision_chain_inconsistent",
  "writer_unsupported",
  "revision_left_out",
] as const;
const INCOMPLETE_EXTRA = [
  "nothing_to_reconstruct",
  "positions_not_folded",
  "balances_not_folded",
] as const;
/** The reasons that decide each status above `incomplete`, in precedence order. */
export const RECONSTRUCTED_STATE_STATUS_REASONS = {
  unavailable: UNAVAILABLE_REASONS,
  indeterminate: INDETERMINATE_REASONS,
  needs_review: REVIEW_REASONS,
} as const;
export const RECONSTRUCTED_STATE_REASONS = [
  ...UNAVAILABLE_REASONS,
  ...INDETERMINATE_REASONS,
  ...REVIEW_REASONS,
  ...RECONSTRUCTION_GAPS.filter(
    (gap) =>
      !(INDETERMINATE_REASONS as readonly string[]).includes(gap) &&
      !(REVIEW_REASONS as readonly string[]).includes(gap) &&
      gap !== "duplicate_claim",
  ),
  ...INCOMPLETE_EXTRA,
] as const;
type ReconstructedStateReason = (typeof RECONSTRUCTED_STATE_REASONS)[number];

export const LATE_UNAVAILABLE_REASONS = [
  "no_end_capture",
  "end_captures_differ",
  "baseline_after_cut",
] as const;
type LateUnavailableReason = (typeof LATE_UNAVAILABLE_REASONS)[number];

/** Everything the answer depends on, pinned (ADR 0054, "Manifest pins"). */
interface ReconstructedStateManifest {
  schemaVersion: typeof RECONSTRUCTED_STATE_QUERY_SCHEMA;
  selectorRelease: typeof KNOWLEDGE_SELECTOR_RELEASE;
  adapterRelease: typeof RECONSTRUCTION_ADAPTER_RELEASE;
  engineRelease: typeof RECONSTRUCTION_ENGINE_RELEASE;
  foldPolicy: string;
  /** The scope, sorted. */
  accounts: string[];
  range: { from: string; to: string };
  basis: ReconstructedStateBasis;
  cut: { requested: KnowledgeCut; resolved: ResolvedCut; knownAt: string | null };
  setVersion: string;
  baseline: { cut: ResolvedCut; setVersion: string } | null;
  identity: { epoch: string; pins: [string, string, number][] };
  aliasRuleVersions: string[];
  coverageProducer: typeof COVERAGE_PRODUCER_NONE;
  snapshots: { startContextId: string; endContextId: string };
  /**
   * Each scope account's mapped sources (`[accountId, sourceId]`, sorted), as
   * `ACCOUNTS_SOURCES_SQL` read them: with the perimeter the snapshot contexts
   * pin, they decide which accounts no reported container lists. A mapping
   * that no capture on either date lists changes neither snapshot context,
   * so it is pinned here (INV09).
   */
  accountSources: [string, string][];
  /**
   * The instrument each trade's stored unit (an instrument identifier) was
   * restated in, as `[identifierId, instrumentId]`, sorted. Empty on the cash
   * basis.
   */
  instrumentUnits: [string, string][];
  /**
   * The parsers whose holdings are compared, each with the days its holdings
   * may run ahead of a trade date, sorted. Empty on the cash basis.
   */
  tradeDateLeads: [string, number][];
  /** The rule the changes were split by, and the list parses each was split by, in the changes' order. */
  listedRowsRelease: typeof LISTED_ROWS_RELEASE;
  listedRows: ListedRowsPin[];
  /** `canonicalDigest` of the fold's own manifest. */
  innerManifestDigest: string;
}

interface ReconstructedStateKnowledge {
  setVersion: string;
  coverage: AdoptedSelection["coverage"];
  revisions: number;
  unlogged: AdoptedSelection["unlogged"];
  inconsistent: AdoptedSelection["inconsistent"];
  identityChanged: AdoptedSelection["identityChanged"];
  conflicts: AdoptedSelection["conflicts"];
  unsupported: AdoptedSelection["unsupported"];
  adapterNotes: AdapterNote[];
}

export interface ReconstructedStateResult {
  schemaVersion: typeof RECONSTRUCTED_STATE_QUERY_SCHEMA;
  status: ReconstructedStateStatus;
  reasons: ReconstructedStateReason[];
  /** The scope, sorted. */
  accounts: string[];
  range: { from: string; to: string };
  basis: ReconstructedStateBasis;
  cut: ReconstructedStateManifest["cut"] | null;
  /**
   * `provisional` for an instant cut at or after the log's last known_at: a
   * later commit from a lagging worker clock can still resolve the same
   * instant to a later sequence. The manifest's resolved sequence reproduces
   * the answer either way. Not part of the manifest.
   */
  cutStanding: CutStanding | null;
  knowledge: ReconstructedStateKnowledge | null;
  reported: {
    start: { date: string; contextId: string };
    end: { date: string; contextId: string };
    /** The holdings a cash answer leaves out: the trade-date answer folds them. */
    positionsNotFolded: number;
    /**
     * The balances a trade-date answer leaves out, a quantity its container
     * reports as a balance (SBI VC) included: the cash answer folds them.
     */
    balancesNotFolded: number;
  } | null;
  reconstruction: ReconstructedState | null;
  late: LateExplanation | null;
  lateUnavailable: LateUnavailableReason | null;
  /**
   * What each cell's reported change is made of by the bank's own list, one
   * entry per cell with a unit, in the cells' order. Empty on the trade-date
   * basis; null without a reconstruction.
   */
  listedRows: ListedRowsChange[] | null;
  manifest: ReconstructedStateManifest | null;
  contextId: string | null;
}

function checkInput(input: ReconstructedStateInput): void {
  const from = parseLocalDate(input.from);
  const to = parseLocalDate(input.to);
  const today = validInstantText(input.now)
    ? captureDate(new Date(Date.parse(input.now)).toISOString())
    : null;
  if (
    !Array.isArray(input.accounts) ||
    input.accounts.length === 0 ||
    input.accounts.length > RECONSTRUCTION_ACCOUNTS_MAX ||
    new Set(input.accounts).size !== input.accounts.length ||
    input.accounts.some(
      (account) => typeof account !== "string" || account.length === 0 || account.length > 256,
    ) ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(input.from) ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(input.to) ||
    from === null ||
    to === null ||
    input.from >= input.to ||
    today === null ||
    !(input.cut === null || validKnowledgeCut(input.cut)) ||
    (input.cut !== null && "instant" in input.cut && !validInstantText(input.cut.instant))
  )
    throw new ReconstructedStateInputError("invalid_query");
  if (daysFromCivil(to) - daysFromCivil(from) > RECONSTRUCTION_RANGE_MAX_DAYS)
    throw new ReconstructedStateInputError("range_too_long");
  if (input.to > today) throw new ReconstructedStateInputError("range_in_future");
  if (!(RECONSTRUCTED_STATE_BASES as readonly string[]).includes(input.basis))
    throw new ReconstructedStateInputError("basis_unsupported");
  if (
    input.cut !== null &&
    "instant" in input.cut &&
    Date.parse(input.cut.instant) > Date.parse(input.now)
  )
    throw new ReconstructedStateInputError("cut_in_future");
}

/**
 * The scope's reported side in the fold's terms: its balances on the cash
 * basis, its holdings on the trade-date basis, never both in one answer.
 */
function reportedSide(
  state: UncountedReportedState,
  basis: ReconstructedStateBasis,
  accounts: readonly string[],
  withoutContainer: readonly string[],
): { side: ReconstructionReportedSide; notFolded: number } {
  const balances: ReconstructionReportedBalance[] = [];
  const positions: ReconstructionReportedPosition[] = [];
  const scope = new Set(accounts);
  let notFolded = 0;
  for (const entry of state.accounts) {
    if (entry.accountId === null || !scope.has(entry.accountId)) continue;
    const account = entry.accountId;
    const captured = new Map(
      entry.snapshots
        .filter((snapshot) => !VPASS_REPORTS.has(snapshot.parserName))
        .map((snapshot) => [snapshot.ref, snapshot]),
    );
    notFolded += (basis === "cash" ? entry.positions : entry.balances).length;
    if (basis === "trade-date")
      for (const position of entry.positions) {
        const snapshot = captured.get(position.snapshotRef);
        if (snapshot === undefined) continue;
        const instrumentId = position.instrument.instrumentId;
        const quantity = decimalFromString(position.quantityText);
        // An unidentified holding keeps a unit of its own, which no trade has.
        const unitRef = instrumentId ?? position.ref;
        positions.push({
          ref: position.ref,
          accountId: account,
          instrumentId,
          quantity: quantity.ok
            ? exactQuantity(unitRef, quantity.value)
            : absentQuantity(unitRef, "missing", "quantity_unreadable"),
          snapshotRef: position.snapshotRef,
          capturedAt: snapshot.capturedAt,
          tradeDateLeadDays: TRADE_DATE_LEAD_DAYS.get(snapshot.parserName) ?? null,
        });
      }
    if (basis === "cash")
      for (const balance of entry.balances) {
        const capturedAt = captured.get(balance.snapshotRef)?.capturedAt;
        if (capturedAt === undefined) continue;
        balances.push({
          ref: balance.ref,
          accountId: account,
          metricId: balance.metric.metricId,
          providerMetric: balance.providerMetric,
          measurementKind: balance.metric.measurementKind,
          signMeaning: balance.metric.signMeaning,
          quantity: balance.amount,
          snapshotRef: balance.snapshotRef,
          capturedAt,
        });
      }
  }
  return {
    side: {
      contextId: state.contextId,
      date: state.date,
      accountsWithoutContainer: [...withoutContainer],
      balances,
      positions,
    },
    notFolded,
  };
}

function refusedIfNot<T>(
  result: ({ ok: true } & T) | { ok: false; error: { code: string; refs: string[] } },
): asserts result is { ok: true } & T {
  if (!result.ok) throw new ReconstructedStateRefusedError(result.error.code, result.error.refs);
}

async function select(
  meta: SelectorMeta,
  cut: ResolvedSelectorCut,
  scope: SelectionScope,
  rows: SelectorRows,
): Promise<{
  selection: AdoptedSelection;
  knowledge: KnowledgeSelection;
  notes: AdapterNote[];
  aliasRuleVersions: string[];
}> {
  const selected = await selectAdopted(selectorInput(meta, cut, scope, rows));
  refusedIfNot(selected);
  const adapted = await adaptedKnowledge(selected.selection);
  refusedIfNot(adapted);
  return {
    selection: selected.selection,
    knowledge: adapted.selection,
    notes: adapted.adapted.notes,
    aliasRuleVersions: adapted.adapted.aliasRuleVersions,
  };
}

/** The units of the trade-date legs a selection holds: instrument identifier ids. */
function tradeUnits(knowledge: KnowledgeSelection): string[] {
  return knowledge.revisions.flatMap(({ revision }) =>
    revision.legs.flatMap((leg) => (leg.basis === "trade-date" ? [leg.quantity.unitRef] : [])),
  );
}

/**
 * The same selection with each trade-date leg in its instrument's unit. A
 * trade stores the identifier its row carried; a holding is listed under the
 * instrument, which several identifiers may map to. A mapping that changed
 * since the trade was written leaves the revision `identity_changed`.
 */
function inInstruments(
  knowledge: KnowledgeSelection,
  units: ReadonlyMap<string, string>,
): KnowledgeSelection {
  return {
    ...knowledge,
    revisions: knowledge.revisions.map((selected) => ({
      ...selected,
      revision: {
        ...selected.revision,
        legs: selected.revision.legs.map((leg) => {
          const unitRef = leg.basis === "trade-date" ? units.get(leg.quantity.unitRef) : undefined;
          return unitRef === undefined ? leg : { ...leg, quantity: { ...leg.quantity, unitRef } };
        }),
      },
    })),
  };
}

/**
 * One scope of accounts, one range, one basis, at one cut. Throws
 * `ReconstructedStateInputError` for a query it does not answer,
 * `EconomicSelectorError` for a bound or a cut the log cannot answer, and
 * `DatedStateLimitError` past the reported-state bound; nothing is cut.
 */
export async function queryReconstructedState(
  sql: SqlExecutor,
  input: ReconstructedStateInput,
): Promise<ReconstructedStateResult> {
  checkInput(input);
  const basis = input.basis as ReconstructedStateBasis;
  const range = { from: input.from, to: input.to };
  const accounts = [...input.accounts].sort();
  const empty = {
    schemaVersion: RECONSTRUCTED_STATE_QUERY_SCHEMA as typeof RECONSTRUCTED_STATE_QUERY_SCHEMA,
    accounts,
    range,
    basis,
  };
  if (!(await economicSelectorAvailable(sql)))
    return {
      ...empty,
      status: "unavailable",
      reasons: ["economic_guard_missing"],
      cut: null,
      cutStanding: null,
      knowledge: null,
      reported: null,
      reconstruction: null,
      late: null,
      lateUnavailable: null,
      listedRows: null,
      manifest: null,
      contextId: null,
    };

  const meta = await readSelectorMeta(sql);
  const requested: KnowledgeCut =
    input.cut ??
    (meta.log.lastSeq === null
      ? { coreEpoch: meta.currentCoreEpoch, instant: new Date(Date.parse(input.now)).toISOString() }
      : { coreEpoch: meta.currentCoreEpoch, commitSeq: meta.log.lastSeq });
  const cut = await resolveSelectorCut(sql, meta, requested);
  const scope: SelectionScope = {
    accounts,
    instruments: null,
    kinds: null,
    legEffects: null,
    basis: null,
    range: null,
  };
  const rows = await loadSelectorRows(sql, scope);
  const now = await select(meta, cut, scope, rows);

  const [startState, endState, sources] = await Promise.all([
    queryDatedState(sql, { date: input.from, accounts, includeStatementsBeforeWindow: false }),
    queryDatedState(sql, { date: input.to, accounts, includeStatementsBeforeWindow: false }),
    sql.all<{ account_id: string; source_id: string }>(ACCOUNTS_SOURCES_SQL, [
      JSON.stringify(accounts),
    ]),
  ]);
  const perimeter = new Set(
    [startState, endState].flatMap((state) => [
      ...state.snapshots
        .filter((snapshot) => !VPASS_REPORTS.has(snapshot.parserName))
        .map((snapshot) => snapshot.sourceId),
      ...state.coverage.containersWithoutSnapshot
        .filter((container) => !VPASS_REPORTS.has(container.parserName))
        .map((container) => container.sourceId),
    ]),
  );
  // Each account by itself: one the perimeter does not list is named as such.
  // The mapped sources read here are pinned in the manifest (`accountSources`).
  const contained = new Set(
    sources.filter((row) => perimeter.has(row.source_id)).map((row) => row.account_id),
  );
  const withoutContainer = accounts.filter((account) => !contained.has(account));
  const start = reportedSide(startState, basis, accounts, withoutContainer);
  const end = reportedSide(endState, basis, accounts, withoutContainer);

  // The late part: the same scope at the cut of the end capture.
  const endCaptures = [
    ...new Set([...end.side.balances, ...end.side.positions].map((row) => row.capturedAt)),
  ];
  let baseline: Awaited<ReturnType<typeof select>> | null = null;
  let lateUnavailable: LateUnavailableReason | null = null;
  if (endCaptures.length === 0) lateUnavailable = "no_end_capture";
  else if (endCaptures.length > 1) lateUnavailable = "end_captures_differ";
  else {
    const baselineCut = await resolveSelectorCut(sql, meta, {
      coreEpoch: cut.cut.coreEpoch,
      instant: endCaptures[0]!,
    });
    if (baselineCut.cut.commitSeq > cut.cut.commitSeq) lateUnavailable = "baseline_after_cut";
    else baseline = await select(meta, baselineCut, scope, rows);
  }

  // A trade's unit is an instrument identifier; the holdings are per instrument.
  const identifiers =
    basis === "trade-date"
      ? [
          ...new Set([
            ...tradeUnits(now.knowledge),
            ...(baseline === null ? [] : tradeUnits(baseline.knowledge)),
          ]),
        ].sort()
      : [];
  const instrumentUnits = (
    identifiers.length === 0
      ? []
      : await sql.all<{ identifier_id: string; instrument_id: string }>(
          LOT_INSTRUMENT_MAPPINGS_SQL,
          [JSON.stringify(identifiers)],
        )
  ).map((row): [string, string] => [row.identifier_id, row.instrument_id]);
  const units = new Map(instrumentUnits);

  const knowledgeAt =
    "instant" in requested
      ? requested.instant
      : (cut.knownAt ?? new Date(Date.parse(input.now)).toISOString());
  const folded = reconstructStateWithLate({
    request: {
      accountIds: accounts,
      startDate: input.from,
      endDate: input.to,
      basis,
      knowledgeAt,
      knowledgeCut: { ...cut.cut },
    },
    policy: RECONSTRUCTION_FOLD_V2,
    start: start.side,
    end: end.side,
    selection: inInstruments(now.knowledge, units),
    baseline: baseline === null ? null : inInstruments(baseline.knowledge, units),
  });
  refusedIfNot(folded);
  const { state, late } = folded;
  const listed = await readListedRows(sql, {
    cells:
      basis === "cash"
        ? state.cells.flatMap(({ accountId, unitRef }) =>
            unitRef === null ? [] : [{ accountId, unitRef }],
          )
        : [],
    start: startState,
    end: endState,
    revisions: now.selection.revisions,
  }).catch((error: unknown) => {
    if (error instanceof ListedRowsBudgetError)
      throw new ReconstructedStateRefusedError(error.message, []);
    throw error;
  });

  // Every reason is the scope's: one account's reason is the answer's
  // (`reconstruction.accounts` and each cell say which account it is).
  const reasons = new Set<ReconstructedStateReason>();
  if (withoutContainer.length > 0) reasons.add("no_reported_container");
  for (const reason of now.selection.coverage.reasons)
    if (reason !== "cut_epoch_not_current") reasons.add(reason);
  if (state.cells.some((cell) => cell.boundary.count > 0)) reasons.add("snapshot_boundary_unknown");
  if (now.selection.identityChanged.length > 0) reasons.add("identity_changed");
  if (now.selection.conflicts.some((conflict) => conflict.dimension === "key"))
    reasons.add("claim_conflict");
  if (now.selection.conflicts.some((conflict) => conflict.dimension === "alias"))
    reasons.add("alias_conflict");
  if (now.selection.inconsistent.length > 0) reasons.add("revision_chain_inconsistent");
  if (now.selection.unsupported.length > 0) reasons.add("writer_unsupported");
  for (const note of now.notes)
    reasons.add(
      note.code === "revision_left_out" || note.code === "leg_left_out"
        ? "revision_left_out"
        : "writer_unsupported",
    );
  for (const cell of state.cells)
    for (const gap of cell.gaps)
      reasons.add(
        gap === "duplicate_claim"
          ? "claim_conflict"
          : (gap as ReconstructionGap & ReconstructedStateReason),
      );
  if (state.accounts.some((account) => account.cells === 0)) reasons.add("nothing_to_reconstruct");
  const notFolded = start.notFolded + end.notFolded;
  if (notFolded > 0) reasons.add(basis === "cash" ? "positions_not_folded" : "balances_not_folded");
  const sorted = RECONSTRUCTED_STATE_REASONS.filter((reason) => reasons.has(reason));
  const status: ReconstructedStateStatus = sorted.some((reason) =>
    (UNAVAILABLE_REASONS as readonly string[]).includes(reason),
  )
    ? "unavailable"
    : sorted.some((reason) => (INDETERMINATE_REASONS as readonly string[]).includes(reason))
      ? "indeterminate"
      : sorted.some((reason) => (REVIEW_REASONS as readonly string[]).includes(reason))
        ? "needs_review"
        : sorted.length > 0
          ? "incomplete"
          : "complete";

  const pins: [string, string, number][] = now.selection.revisions
    .flatMap((revision) =>
      Object.entries(revision.seal?.identityPins ?? {}).map(
        ([subject, pinned]): [string, string, number] => [
          `${revision.eventId}@${revision.revision}`,
          subject,
          pinned,
        ],
      ),
    )
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const manifest: ReconstructedStateManifest = {
    schemaVersion: RECONSTRUCTED_STATE_QUERY_SCHEMA,
    selectorRelease: KNOWLEDGE_SELECTOR_RELEASE,
    adapterRelease: RECONSTRUCTION_ADAPTER_RELEASE,
    engineRelease: RECONSTRUCTION_ENGINE_RELEASE,
    foldPolicy: RECONSTRUCTION_FOLD_V2.policyId,
    accounts,
    range,
    basis,
    cut: { requested: { ...requested }, resolved: { ...cut.cut }, knownAt: cut.knownAt },
    setVersion: now.selection.setVersion,
    baseline:
      baseline === null
        ? null
        : { cut: { ...baseline.selection.cut }, setVersion: baseline.selection.setVersion },
    identity: { epoch: now.selection.currentIdentityEpoch, pins },
    aliasRuleVersions: now.aliasRuleVersions,
    coverageProducer: COVERAGE_PRODUCER_NONE,
    snapshots: { startContextId: start.side.contextId, endContextId: end.side.contextId },
    accountSources: sources
      .map((row): [string, string] => [row.account_id, row.source_id])
      .sort((a, b) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
      ),
    instrumentUnits,
    tradeDateLeads:
      basis === "trade-date" ? [...TRADE_DATE_LEAD_DAYS].sort(([a], [b]) => (a < b ? -1 : 1)) : [],
    listedRowsRelease: LISTED_ROWS_RELEASE,
    listedRows: listed.pins,
    innerManifestDigest: await canonicalDigest(state.manifest),
  };
  return {
    ...empty,
    status,
    reasons: sorted,
    cut: manifest.cut,
    cutStanding: now.selection.cutStanding,
    knowledge: {
      setVersion: now.selection.setVersion,
      coverage: now.selection.coverage,
      revisions: now.selection.revisions.length,
      unlogged: now.selection.unlogged,
      inconsistent: now.selection.inconsistent,
      identityChanged: now.selection.identityChanged,
      conflicts: now.selection.conflicts,
      unsupported: now.selection.unsupported,
      adapterNotes: now.notes,
    },
    reported: {
      start: { date: input.from, contextId: start.side.contextId },
      end: { date: input.to, contextId: end.side.contextId },
      positionsNotFolded: basis === "cash" ? notFolded : 0,
      balancesNotFolded: basis === "cash" ? 0 : notFolded,
    },
    reconstruction: state,
    late,
    lateUnavailable,
    listedRows: listed.changes,
    manifest,
    contextId: await canonicalDigest(manifest),
  };
}
