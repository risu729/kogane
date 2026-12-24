import { debitDocumentFilename } from "./debit";
import { documentFilename, documentUnitKey } from "./documents";
import {
  validateMyJcbCreditExport,
  type MyJcbExportKind,
} from "../../../packages/domain/src/myjcb-statement-export";
import {
  validateMyJcbDebitExport,
  type MyJcbDebitExportKind,
} from "../../../packages/domain/src/myjcb-debit-export";
import { readMyJcbJPointResponse } from "../../../packages/domain/src/myjcb-jpoint-response";
import { readJPointHistory } from "../../../packages/domain/src/myjcb-jpoint-history";
// MyJCB → the shared DATA bucket (unified plan 03, U09).
//
// The collector already redacts every statement page it keeps
// (`redactedStatementHtml`): scripts, styles, textareas, link and form targets
// and every `value=` attribute are gone and card numbers in text are replaced
// before anything is written. Those are the bytes the central path stores, so
// shared mode stores exactly them — and re-checks the redaction invariants the
// central path enforces before a byte goes into the shared bucket, because a
// collector regression must fail the run rather than publish a session token
// or a card number (G3-08).
//
// The collector manifest records a stopped connection as a closed stop code, a
// month position and a count of the months it kept (ADR 0005's amendment), so
// the free text of an upstream error never reaches the shared bucket either.
import { bonusPaymentPage } from "./parsers";
import { assertRedactedHtml } from "./redaction";
import {
  CONNECTION_STOP_CODES,
  JPOINT_COLLECTION_CODES,
  DEBIT_OTHER_CODES,
  MAX_DETAIL_POSITION,
  SCHEDULE_PAGE_CODES,
  UNREAD_MONTH_CODES,
  type CollectionFailure,
  type CollectionManifest,
  type ConnectionStopCode,
  type ConnectionSummary,
  type DebitOtherCode,
  type ExportOffer,
  type RawArtifact,
  type SchedulePage,
  type StoredArtifact,
  type UnreadMonth,
} from "./types";
import {
  objectKey,
  persistRun,
  type CoverageStatus,
  type PersistArtifact,
  type PersistRunPlan,
  type PersistRunResult,
  type ProviderOutcome,
  type R2BucketLike,
  type TerminalReport,
  type TerminalTransformation,
  type TerminalUnit,
  type UsageCheckResult,
  sha256Hex,
  usageCheckReport,
} from "../../../packages/collection/src/index";

export const SOURCE = "myjcb";
/** `collector-<collector id>`: the producer the Processor's route for this source names (ADR 0014). */
export const PRODUCER = "collector-myjcb";
/**
 * What derives a ledger or the discovery record from provider pages: this
 * collector, named by its collector id (ADR 0021).
 */
const TRANSFORMER_ID = PRODUCER;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
/** Only the observed credit export datasets are admitted as original documents. */
const documentDataset = (dataset: string): boolean => /^credit-(?:csv|pdf|ofx)$/u.test(dataset);
/** A debit period's original file, kept unparsed (ADR 0101's 2026-12-10 amendment). */
const debitDocumentDataset = (dataset: string): boolean => /^debit-(?:csv|pdf)$/u.test(dataset);
const historyDataset = (dataset: string): boolean =>
  dataset === "jpoint-history" || dataset === "jpoint-history-html" || dataset === "jpoint-inquiry";

/** One connection's finished collection, as the worker saw it. */
export interface SharedConnectionRun {
  readonly summary: ConnectionSummary;
  readonly artifacts: readonly RawArtifact[];
}

export interface SharedRunInput {
  readonly schemaVersion: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly status: CollectionManifest["status"];
  readonly trigger: CollectionManifest["trigger"];
  readonly connections: readonly SharedConnectionRun[];
  readonly failures: readonly CollectionFailure[];
  /**
   * Set when an operation requested this run (unified plan 02 §5). U08
   * dispatches collection operations; the cron and the admin trigger leave
   * both undefined.
   */
  readonly operationId?: string;
  readonly attemptId?: string;
  /** Shared by the per-source runs of one multi-source session (03 §3). */
  readonly acquisitionSessionRef?: string;
}

export interface SharedRunOutcome {
  readonly result: PersistRunResult;
  readonly artifactCount: number;
}

/**
 * The Workers `R2Bucket` provides everything `R2BucketLike` names; the two
 * declarations differ only in how the optional `onlyIf` put option is written
 * under `exactOptionalPropertyTypes`, so the binding is narrowed here once
 * rather than at every call site.
 */
export function sharedBucket(binding: R2Bucket): R2BucketLike {
  return binding as unknown as R2BucketLike;
}

/**
 * The artifact role vocabulary the central contract already uses for MyJCB,
 * so a terminal registers the same way the importer registered the same
 * bytes.
 */
export function artifactRole(artifact: RawArtifact): string {
  if (artifact.mediaType.startsWith("text/html")) return "sanitized_provider_capture";
  if (artifact.dataset === "credit-past-months" || artifact.dataset === "jpoint-balance")
    return "provider_response";
  if (documentDataset(artifact.dataset) || debitDocumentDataset(artifact.dataset)) {
    return "provider_export";
  }
  return "collector_derived";
}

function bodyBytes(body: string | ArrayBuffer): Uint8Array {
  return typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
}

/**
 * A connection's coverage of what the run set out to collect (ADR 0026). A
 * `success` connection enumerated its credit months from the menu and the
 * past-months response and kept every one of them: the page and the ledger
 * the collector derives from a page that states its state. Credit files use
 * independent document units and never decide this financial connection's coverage.
 * `collectConnection` reports `partial` when a month is kept unread: its page
 * shows rows but no stated state, or rows under the observed third ledger
 * header (the rows were kept as HTML only), and when
 * a month's fetch, state, period, ledger or export failed: the connection
 * stopped there and kept the months before it (ADR 0005's amendment). Either
 * unit stays `partial`. A connection that stopped before its first credit
 * month keeps nothing and is `unknown`.
 *
 * The months are the menu positions under 「最新のご利用明細」 and 「過去の明細」
 * and the past-months response's; the positions under
 * 「ボーナス#回払い・ショッピングスキップ払い」 are payment schedule pages, stored
 * as `credit-skip-payment-NN.html` (the ショッピングスキップ払い page, amendment
 * (e)) or `credit-schedule-NN.html` (any other) and never part of the
 * coverage, whether they show rows or failed to fetch (ADR 0005's amendment
 * (c)). A month position whose page carries the ショッピングスキップ払い h1 is
 * that schedule page and not a month either (amendment (h)).
 */
function coverage(status: ConnectionSummary["status"]): CoverageStatus {
  if (status === "success") return "complete";
  return status === "partial" ? "partial" : "unknown";
}

function debitOtherCode(code: string): DebitOtherCode {
  const known = DEBIT_OTHER_CODES.find((value) => value === code);
  if (known === undefined) throw new Error("debit_other_code_invalid");
  return known;
}

/**
 * The run's coverage is a claim about the cards' history, not about the
 * snapshot the run requested: a card exposes a rolling set of statement
 * periods, so even a fully successful run is `partial` here. Registration
 * records it on the run and derives no outcome from it (ADR 0026).
 */
function runCoverage(status: CollectionManifest["status"]): CoverageStatus {
  return status === "failed" ? "unknown" : "partial";
}

/** A blocked connection is a state to report, never a reason to retry a login
 * (source policy, G3-10/G3-11). A stopped connection's unit carries the stage
 * it stopped at. One that ran to the end but kept months unread carries
 * `scheduled_payments_page` when every unread month is under the observed third
 * ledger header (ADR 0005's second amendment), and `collector_partial`
 * otherwise, as before. */
export function connectionErrorCode(summary: ConnectionSummary): string | undefined {
  if (summary.status === "success") return undefined;
  if (summary.stopCode !== undefined) return stopCode(summary.stopCode);
  if (summary.status === "human-required") return "human_required";
  if (summary.status !== "partial") return "collector_failed";
  const unread = new Set((summary.unreadMonths ?? []).map((month) => month.code));
  return unread.size === 1 && unread.has("scheduled_payments_page")
    ? "scheduled_payments_page"
    : "collector_partial";
}

function runErrorCode(input: SharedRunInput): string | undefined {
  if (input.status === "success") return undefined;
  // When every connection that is not whole says the same thing (all wait for
  // a person, or all stopped at the same stage), the run carries that code;
  // otherwise the coarse one, and each unit keeps its own.
  const codes = new Set(
    input.connections
      .filter((connection) => connection.summary.status !== "success")
      .map((connection) => connectionErrorCode(connection.summary)),
  );
  const [only] = codes;
  if (
    codes.size === 1 &&
    only !== undefined &&
    (STOP_CODES.has(only) || only === "scheduled_payments_page")
  )
    return only;
  return input.status === "partial" ? "collector_partial" : "collector_failed";
}

function identifier(value: string | undefined, code: string): string | undefined {
  if (value === undefined) return undefined;
  if (!IDENTIFIER.test(value)) throw new Error(code);
  return value;
}

const STOP_CODES: ReadonlySet<string> = new Set(CONNECTION_STOP_CODES);

/** A stop code from the closed list, or a refused plan. */
function stopCode(value: string): ConnectionStopCode {
  if (!STOP_CODES.has(value)) throw new Error("manifest_stop_code_invalid");
  return value as ConnectionStopCode;
}

/** A month position (`detailMonth`), or a refused plan. */
function position(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_DETAIL_POSITION) {
    throw new Error("manifest_stop_position_invalid");
  }
  return value;
}

const UNREAD_CODES: ReadonlySet<string> = new Set(UNREAD_MONTH_CODES);
const SCHEDULE_CODES: ReadonlySet<string> = new Set(SCHEDULE_PAGE_CODES);
const EXPORT_KINDS: ReadonlySet<string> = new Set(["csv", "pdf", "ofx"]);

/** Each unread month as a position and a code from `UNREAD_MONTH_CODES`, or a refused plan. */
function unreadMonths(months: readonly UnreadMonth[]): UnreadMonth[] {
  return months.map((month) => {
    if (!UNREAD_CODES.has(month.code)) throw new Error("manifest_unread_code_invalid");
    return { position: position(month.position), code: month.code };
  });
}

/** Each schedule page as a position and a code from `SCHEDULE_PAGE_CODES`, or a refused plan. */
function schedulePages(pages: readonly SchedulePage[]): SchedulePage[] {
  return pages.map((page) => {
    if (!SCHEDULE_CODES.has(page.code)) throw new Error("manifest_schedule_code_invalid");
    return { position: position(page.position), code: page.code };
  });
}

/**
 * The count of stored schedule pages: it must be the number of entries coded
 * `scheduled_payments_page`, or the plan is refused.
 */
function schedulePageCount(pages: readonly SchedulePage[], count: number | undefined): number {
  const stored = pages.filter((page) => page.code === "scheduled_payments_page").length;
  if (count !== stored) throw new Error("manifest_schedule_count_invalid");
  return stored;
}

/**
 * A connection that lists no schedule page states no count either: a count
 * without its entries is refused rather than dropped.
 */
function noSchedulePages(count: number | undefined): Record<string, never> {
  if (count !== undefined) throw new Error("manifest_schedule_count_invalid");
  return {};
}

/** Each export offer as a position and closed kinds, or a refused plan. */
function exportOffers(offers: readonly ExportOffer[]): ExportOffer[] {
  return offers.map((offer) => {
    if (offer.kinds.length === 0 || offer.kinds.some((kind) => !EXPORT_KINDS.has(kind)))
      throw new Error("manifest_export_kind_invalid");
    return { position: position(offer.position), kinds: [...new Set(offer.kinds)] };
  });
}

/**
 * The collector manifest the shared bucket stores. Each connection and each
 * failure is rebuilt field by field from closed values: a status, counts, a
 * stop code from `CONNECTION_STOP_CODES` and a month position. No error
 * message, provider text or amount has a field to travel in, and a code
 * outside the list refuses the plan. Each artifact names the
 * content-addressed object that was written.
 */
function manifestBytes(
  input: SharedRunInput,
  connections: readonly ConnectionSummary[],
  stored: readonly StoredArtifact[],
): Uint8Array {
  const manifest: CollectionManifest = {
    schemaVersion: input.schemaVersion,
    source: "myjcb",
    runId: input.runId,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    status: input.status,
    trigger: input.trigger,
    connections: connections.map((connection) => ({
      ...(connection.debitOtherCode === undefined
        ? {}
        : { debitOtherCode: debitOtherCode(connection.debitOtherCode) }),
      ...(connection.jpointCode === undefined
        ? {}
        : { jpointCode: pointCode(connection.jpointCode) }),
      ...(connection.jpointHistoryCode === undefined
        ? {}
        : { jpointHistoryCode: pointCode(connection.jpointHistoryCode) }),
      ...(connection.documentCode === "partial" ? { documentCode: "partial" as const } : {}),
      ...(connection.documentResults === undefined
        ? {}
        : {
            documentResults: connection.documentResults.map(({ period, kind, code }) => ({
              period,
              kind,
              code,
            })),
          }),
      connectionId: connection.connectionId,
      bootstrapMode: connection.bootstrapMode,
      ...switchFields(connection, connections),
      status: connection.status,
      cardCount: connection.cardCount,
      periodCount: connection.periodCount,
      artifactCount: connection.artifactCount,
      ...(connection.stopCode === undefined
        ? {}
        : {
            stopCode: stopCode(connection.stopCode),
            ...(connection.stopPosition === undefined
              ? {}
              : { stopPosition: position(connection.stopPosition) }),
            capturedMonthCount: connection.capturedMonthCount ?? 0,
          }),
      ...(connection.unreadMonths === undefined || connection.unreadMonths.length === 0
        ? {}
        : { unreadMonths: unreadMonths(connection.unreadMonths) }),
      ...(connection.exportOffers === undefined || connection.exportOffers.length === 0
        ? {}
        : {
            exportOffers: exportOffers(connection.exportOffers),
            documentCode:
              connection.documentCode === "partial"
                ? ("partial" as const)
                : connection.documentResults === undefined
                  ? ("statement_export_bytes_unverified" as const)
                  : connection.documentResults.every((doc) => doc.code === "collected")
                    ? ("collected" as const)
                    : ("partial" as const),
          }),
      ...(connection.schedulePages === undefined || connection.schedulePages.length === 0
        ? noSchedulePages(connection.schedulePageCount)
        : {
            schedulePages: schedulePages(connection.schedulePages),
            schedulePageCount: schedulePageCount(
              connection.schedulePages,
              connection.schedulePageCount,
            ),
          }),
    })),
    artifacts: stored,
    failures: input.failures.map((failure) => ({
      connectionId: failure.connectionId,
      operation: "collect",
      code: stopCode(failure.code),
      ...(failure.position === undefined ? {} : { position: position(failure.position) }),
    })),
  };
  return new TextEncoder().encode(JSON.stringify(manifest));
}

/** Build the persist plan for a finished run. Pure apart from hashing. */
export async function myJcbRunPlan(input: SharedRunInput): Promise<PersistRunPlan> {
  if (
    input.status === "success" &&
    input.connections.some(
      ({ summary }) =>
        summary.documentCode === "partial" ||
        (summary.documentResults ?? []).some((doc) => doc.code !== "collected"),
    )
  )
    input = { ...input, status: "partial" };
  const outcome: ProviderOutcome = input.status;
  const errorCode = runErrorCode(input);
  // A failed run keeps no artifact: there is nothing whose persistence could
  // be claimed, and the terminal states the failure on its own (G1-09). Its
  // connections stay units with no artifact, so each one's stop code is in
  // the terminal (ADR 0005's amendment).
  const failed = outcome === "failed";

  const artifacts: PersistArtifact[] = [];
  const stored: StoredArtifact[] = [];
  const transformations: TerminalTransformation[] = [];
  const units: TerminalUnit[] = [];
  for (const connection of input.connections) {
    const unitKey = connection.summary.connectionId;
    const kept = failed ? [] : connection.artifacts;
    for (const artifact of kept) {
      const bytes = bodyBytes(artifact.body);
      const role = artifactRole(artifact);
      if (documentDataset(artifact.dataset)) {
        const kind = artifact.dataset.slice(7) as MyJcbExportKind;
        const result = connection.summary.documentResults?.filter(
          (doc) => doc.period === artifact.period && doc.kind === kind && doc.code === "collected",
        );
        const mediaType =
          kind === "csv"
            ? "text/csv; charset=windows-31j"
            : kind === "pdf"
              ? "application/pdf"
              : "application/x-ofx; charset=utf-8";
        if (
          typeof artifact.body === "string" ||
          result?.length !== 1 ||
          artifact.statementState !== "confirmed" ||
          artifact.period === undefined ||
          artifact.filename !== documentFilename(artifact.period, kind) ||
          artifact.mediaType !== mediaType
        )
          throw new Error("myjcb_document_metadata_invalid");
        validateMyJcbCreditExport(kind, bytes);
      }
      if (debitDocumentDataset(artifact.dataset)) {
        const kind = artifact.dataset.slice(6) as MyJcbDebitExportKind;
        const sequence = /^debit-document-(0[0-9]|1[0-4])\.(?:csv|pdf)$/u.exec(artifact.filename);
        if (
          typeof artifact.body === "string" ||
          sequence === null ||
          artifact.filename !== debitDocumentFilename(Number(sequence[1]), kind) ||
          artifact.statementState !== "debit" ||
          artifact.period !== undefined ||
          artifact.mediaType !==
            (kind === "csv" ? "text/csv; charset=windows-31j" : "application/pdf")
        )
          throw new Error("myjcb_debit_document_metadata_invalid");
        validateMyJcbDebitExport(kind, bytes);
      }
      if (artifact.dataset === "jpoint-balance") {
        if (
          artifact.filename !== "jpoint-balance.json" ||
          artifact.mediaType !== "application/json" ||
          connection.summary.jpointCode !== "collected"
        )
          throw new Error("jpoint_artifact_metadata_invalid");
        readMyJcbJPointResponse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
      }
      if (artifact.dataset === "jpoint-history") {
        if (
          artifact.filename !== "jpoint-history.json" ||
          artifact.mediaType !== "application/json" ||
          connection.summary.jpointHistoryCode !== "collected"
        )
          throw new Error("jpoint_history_artifact_metadata_invalid");
        readJPointHistory(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      }
      if (role === "sanitized_provider_capture") {
        // The redaction the collector applied is re-checked here, against the
        // same invariants the central path enforces, before the bytes leave
        // the Worker.
        assertRedactedHtml(new TextDecoder().decode(bytes));
      }
      const sha256 = await sha256Hex(bytes);
      const artifactKey = `${unitKey}/${artifact.filename}`;
      artifacts.push({
        artifactKey,
        sha256,
        byteSize: bytes.byteLength,
        mediaType: artifact.mediaType.split(";", 1)[0]!.trim(),
        role,
        unitKey: documentDataset(artifact.dataset)
          ? documentUnitKey(unitKey, artifact.period!, artifact.dataset.slice(7) as MyJcbExportKind)
          : historyDataset(artifact.dataset)
            ? `${unitKey}:j-point-history`
            : artifact.dataset === "jpoint-balance"
              ? pointUnitKey(unitKey)
              : artifact.dataset.startsWith("debit-other-")
                ? `${unitKey}:debit-other`
                : unitKey,
        body: { kind: "bytes", bytes },
      });
      stored.push({
        dataset: artifact.dataset,
        key: objectKey(sha256),
        mediaType: artifact.mediaType,
        sha256,
        bytes: bytes.byteLength,
        ...(artifact.statementState ? { statementState: artifact.statementState } : {}),
        ...(artifact.period ? { period: artifact.period } : {}),
      });
      if (role === "sanitized_provider_capture") {
        transformations.push({
          transformationId: `redacted:${artifactKey.replaceAll("/", ":")}`,
          stepKind: "redacted",
          transformerId: "myjcb-sanitizer",
          // v3: person-name cells are kept as displayed again; v2 (#333)
          // replaced them, which ADR 0029's amendment 2 withdrew. The version
          // moves forward so each stored run still says which step wrote it.
          transformerVersion: "v3",
          // The provider HTML was deliberately not retained.
          inputArtifactKeys: [],
          outputArtifactKey: artifactKey,
        });
      }
      if (role === "collector_derived") {
        // What a derived artifact was derived from (ADR 0021). A
        // `credit-ledger-NN.json` is parsed from the statement page before
        // redaction, and `discovery.json` from the login and mypage
        // responses; none of those bytes is kept. The redacted capture of the
        // statement page is not the ledger's input (the sanitizer rewrites
        // text as well as attributes), so naming it would invent a parent:
        // the step names no input and registers as
        // `source_bytes_not_available`.
        transformations.push({
          transformationId: `extracted:${artifactKey.replaceAll("/", ":")}`,
          stepKind: "extracted",
          transformerId: TRANSFORMER_ID,
          transformerVersion: input.schemaVersion,
          inputArtifactKeys: [],
          outputArtifactKey: artifactKey,
        });
      }
    }
    if (connection.summary.documentCode === "partial")
      units.push({
        unitKey: `${unitKey}:document-discovery`,
        unitKind: "statement-document-discovery",
        artifactCount: 0,
        coverageStatus: "unknown",
        safeErrorCode: "statement_export_offer_unsupported",
      });
    const documentResults = connection.summary.documentResults;
    const documentArtifacts = kept.filter((artifact) => documentDataset(artifact.dataset));
    const documentKeys = new Set<string>();
    for (const doc of documentResults ?? []) {
      if (
        !["collected", "unavailable", "budget_exhausted"].includes(doc.code) ||
        !EXPORT_KINDS.has(doc.kind)
      )
        throw new Error("myjcb_document_outcome_invalid");
      const key = documentUnitKey(unitKey, doc.period, doc.kind);
      if (documentKeys.has(key)) throw new Error("myjcb_document_outcome_duplicate");
      documentKeys.add(key);
      const count = documentArtifacts.filter(
        (artifact) => artifact.filename === documentFilename(doc.period, doc.kind),
      ).length;
      if (!failed && count !== (doc.code === "collected" ? 1 : 0))
        throw new Error("myjcb_document_artifact_count_invalid");
      units.push({
        unitKey: key,
        unitKind: "statement-document",
        artifactCount: count,
        coverageStatus: !failed && doc.code === "collected" ? "complete" : "unknown",
        ...(!failed && doc.code === "collected"
          ? {}
          : {
              safeErrorCode:
                doc.code === "budget_exhausted"
                  ? "statement_export_budget_exhausted"
                  : "statement_export_unavailable",
            }),
      });
    }
    if (documentResults === undefined && documentArtifacts.length)
      throw new Error("myjcb_document_outcome_missing");
    const point = connection.summary.jpointCode;
    const history = connection.summary.jpointHistoryCode;
    const historyArtifacts = kept.filter((a) => historyDataset(a.dataset));
    if (history !== undefined && history !== "unsupported") {
      pointCode(history);
      const normalized = historyArtifacts.filter((a) => a.dataset === "jpoint-history").length;
      if (
        !failed &&
        ((history === "collected" && (normalized !== 1 || historyArtifacts.length !== 3)) ||
          (history !== "collected" && normalized !== 0))
      )
        throw new Error("jpoint_history_artifact_count_invalid");
      units.push({
        unitKey: `${unitKey}:j-point-history`,
        unitKind: "reward-history",
        artifactCount: historyArtifacts.length,
        coverageStatus: !failed && history === "collected" ? "complete" : "unknown",
        ...(!failed && history === "collected"
          ? {}
          : { safeErrorCode: failed ? "jpoint_history_stopped" : `jpoint_history_${history}` }),
      });
    } else if (historyArtifacts.length) throw new Error("jpoint_history_outcome_missing");
    const otherArtifacts = kept.filter((artifact) =>
      artifact.dataset.startsWith("debit-other-"),
    ).length;
    const otherCode = connection.summary.debitOtherCode;
    if (otherCode !== undefined) {
      // A card without the service has nothing left to read. Its menu, the
      // unit's one artifact, says so.
      const read = !failed && debitOtherCode(otherCode) !== "partial";
      units.push({
        unitKey: `${unitKey}:debit-other`,
        unitKind: "debit-other-statements",
        artifactCount: otherArtifacts,
        coverageStatus: read ? "complete" : "partial",
        ...(read ? {} : { safeErrorCode: "debit_other_unobserved" }),
      });
    } else if (otherArtifacts !== 0) throw new Error("debit_other_outcome_missing");
    const pointArtifacts = kept.filter((artifact) => artifact.dataset === "jpoint-balance").length;
    if (point !== undefined && point !== "unsupported") {
      pointCode(point);
      if (
        !failed &&
        ((point === "collected" && pointArtifacts !== 1) ||
          (point !== "collected" && pointArtifacts !== 0))
      ) {
        throw new Error("jpoint_artifact_count_invalid");
      }
      units.push({
        unitKey: pointUnitKey(unitKey),
        unitKind: "reward-balance",
        artifactCount: pointArtifacts,
        coverageStatus: !failed && point === "collected" ? "complete" : "unknown",
        ...(!failed && point === "collected"
          ? {}
          : { safeErrorCode: failed ? "jpoint_stopped" : `jpoint_${point}` }),
      });
    } else if (pointArtifacts !== 0) throw new Error("jpoint_outcome_missing");
    const cardSwitch = connection.summary.cardSwitch;
    if (cardSwitch !== undefined) {
      const reached = switchOutcome(cardSwitch);
      // The switch's own unit: whether every configured card was reached.
      // Each card's statements are its own connection unit (ADR 0137).
      units.push({
        unitKey: `${unitKey}:card-switch`,
        unitKind: "card-switch",
        artifactCount: 0,
        coverageStatus: failed ? "unknown" : reached.code === "complete" ? "complete" : "partial",
        ...(!failed && reached.code === "complete"
          ? {}
          : { safeErrorCode: failed ? "card_switch_stopped" : "card_switch_incomplete" }),
      });
    }
    const connectionCode = connectionErrorCode(connection.summary);
    units.push({
      unitKey,
      unitKind: "connection",
      artifactCount:
        kept.length -
        pointArtifacts -
        otherArtifacts -
        historyArtifacts.length -
        documentArtifacts.length,
      coverageStatus: failed ? "unknown" : coverage(connection.summary.status),
      ...(connectionCode === undefined ? {} : { safeErrorCode: connectionCode }),
    });
  }

  const summaries = input.connections.map((connection) => connection.summary);
  if (artifacts.length > 0) {
    const bytes = manifestBytes(input, summaries, stored);
    artifacts.push({
      artifactKey: "manifest.json",
      sha256: await sha256Hex(bytes),
      byteSize: bytes.byteLength,
      mediaType: "application/json",
      role: "collector_manifest",
      body: { kind: "bytes", bytes },
    });
  }

  const reports: TerminalReport[] = [
    {
      reportRef: "terminal",
      reportKind: "terminal",
      scope: "run",
      outcome,
      ...(errorCode === undefined ? {} : { safeErrorCode: errorCode }),
    },
    ...input.connections.flatMap((connection) => {
      const usage = bonusPaymentUsage(connection);
      return usage === null
        ? []
        : [usageCheckReport("bonus-payment", usage, connection.summary.connectionId)];
    }),
  ];
  const operationId = identifier(input.operationId, "shared_operation_id_invalid");
  const sessionRef = identifier(input.acquisitionSessionRef, "shared_session_ref_invalid");
  return {
    run: {
      source: SOURCE,
      producer: PRODUCER,
      producerVersion: input.schemaVersion,
      runId: input.runId,
      attemptId: identifier(input.attemptId, "shared_attempt_id_invalid") ?? input.runId,
      ...(operationId === undefined ? {} : { operationId }),
      ...(sessionRef === undefined ? {} : { acquisitionSessionRef: sessionRef }),
      // A run takes whatever statement periods the card currently exposes, so
      // it is a snapshot of the connections, not a requested window.
      requestedScope: {
        scopeKind: "full_snapshot",
        startValue: null,
        endValue: null,
        unitKeys: units.map((unit) => unit.unitKey),
      },
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      providerOutcome: outcome,
      coverageStatus: runCoverage(input.status),
      persistenceComplete: true,
      ...(errorCode === undefined ? {} : { safeErrorCode: errorCode }),
      // Each unit states its own coverage unchanged. A whole connection is
      // `complete`, which registration turns into the unit outcome `success`
      // that the Processor's eligibility rules read (ADR 0026).
      units,
      // The statement periods are provider labels, not machine ranges; they
      // stay in the collector manifest rather than becoming terminal ranges.
      ranges: [],
      reports,
      transformations,
    },
    artifacts,
  };
}

/**
 * Persist a finished run into the shared bucket. The terminal is written last
 * by the helper; a failed put returns `incomplete` with a checkpoint and no
 * terminal, which the caller must not report as a completed run (G1-01).
 */
export async function persistSharedRun(
  bucket: R2BucketLike,
  input: SharedRunInput,
): Promise<SharedRunOutcome> {
  const plan = await myJcbRunPlan(input);
  const result = await persistRun(bucket, plan);
  return { result, artifactCount: plan.artifacts.length };
}

/** Best effort: a log failure must not turn a persisted run into a failed run. */
export function logSharedRunDiagnostic(input: SharedRunInput, outcome: SharedRunOutcome): void {
  try {
    console.log(JSON.stringify(sharedRunDiagnostic(input, outcome)));
  } catch {
    /* Preserve the provider and persistence result; never retry collection. */
  }
}

/** Safe, code-only diagnostics for a persist attempt: no provider text, no
 * amounts, no bodies. */
export function sharedRunDiagnostic(
  input: SharedRunInput,
  outcome: SharedRunOutcome,
): Record<string, unknown> {
  const result = outcome.result;
  return {
    event: "myjcb-shared-collection",
    runId: input.runId,
    status: input.status,
    persistence: result.outcome,
    connectionCount: input.connections.length,
    coverageStatus: runCoverage(input.status),
    coverageReason: input.status === "failed" ? "collection-unavailable" : "rolling-window",
    completeConnectionCount: input.connections.filter((c) => c.summary.status === "success").length,
    incompleteConnectionCount: input.connections.filter((c) => c.summary.status !== "success")
      .length,
    artifactCount: outcome.artifactCount,
    ...(result.outcome === "incomplete"
      ? {
          reasonCode: result.reasonCode,
          persistedCount: result.checkpoint.persistedArtifactKeys.length,
          pendingCount: result.checkpoint.pendingArtifactKeys.length,
        }
      : {}),
    ...(result.outcome === "conflict" ? { reasonCode: result.reasonCode } : {}),
  };
}

/**
 * A switched card's manifest fields, or a root's switch outcome, rebuilt from
 * closed values: the root must be another connection of the same run that was
 * not itself switched to, and the card's id is that root's followed by `--`.
 */
function switchFields(
  connection: ConnectionSummary,
  connections: readonly ConnectionSummary[],
): Partial<Pick<ConnectionSummary, "reachedBy" | "rootConnectionId" | "cardSwitch">> {
  if (connection.reachedBy === undefined && connection.rootConnectionId === undefined)
    return connection.cardSwitch === undefined
      ? {}
      : { cardSwitch: switchOutcome(connection.cardSwitch) };
  const root = connections.find((other) => other.connectionId === connection.rootConnectionId);
  if (
    connection.reachedBy !== "switch" ||
    connection.cardSwitch !== undefined ||
    root === undefined ||
    root.reachedBy !== undefined ||
    root.cardSwitch === undefined ||
    !connection.connectionId.startsWith(`${root.connectionId}--`)
  )
    throw new Error("manifest_card_switch_invalid");
  return { reachedBy: "switch", rootConnectionId: root.connectionId };
}

function switchOutcome(
  value: NonNullable<ConnectionSummary["cardSwitch"]>,
): NonNullable<ConnectionSummary["cardSwitch"]> {
  const { code, cardCount, reachedCount } = value;
  if (
    !Number.isInteger(cardCount) ||
    !Number.isInteger(reachedCount) ||
    cardCount < 1 ||
    reachedCount < 0 ||
    reachedCount > cardCount ||
    code !== (reachedCount === cardCount ? "complete" : "partial")
  )
    throw new Error("manifest_card_switch_invalid");
  return { code, cardCount, reachedCount };
}

/**
 * Whether a card has bonus payments scheduled (ADR 0152). No parser reads the
 * ボーナス払い page, stored as `credit-schedule-NN.html` with any page whose
 * heading was never observed, because it has never been seen with rows. Null
 * for a connection whose menu lists no schedule page (a debit card), and for
 * one that stopped before it was known to be a credit card.
 */
function bonusPaymentUsage({ summary, artifacts }: SharedConnectionRun): UsageCheckResult | null {
  const credit = artifacts.some((artifact) => artifact.dataset === "credit-menu");
  if (!summary.schedulePages?.length)
    return summary.stopCode !== undefined && (credit || summary.stopCode.startsWith("credit_"))
      ? "unreadable"
      : null;
  const pages = artifacts
    .filter((artifact) => artifact.filename.startsWith("credit-schedule-"))
    .map(({ body }) => (typeof body === "string" ? bonusPaymentPage(body) : undefined));
  if (pages.includes("rows")) return "in_use";
  return pages.length > 0 &&
    pages.every((page) => page === "empty") &&
    summary.schedulePages.every((page) => page.code !== "schedule_page_fetch")
    ? "unused"
    : "unreadable";
}

function pointUnitKey(connectionId: string): string {
  return `${connectionId}:j-point`;
}
function pointCode(code: string): NonNullable<ConnectionSummary["jpointCode"]> {
  if (!(JPOINT_COLLECTION_CODES as readonly string[]).includes(code))
    throw new Error("manifest_jpoint_code_invalid");
  return code as NonNullable<ConnectionSummary["jpointCode"]>;
}
