// Vpass → the shared DATA bucket (unified plan 03, U09).
//
// The legacy path stores the raw response envelopes in the per-source bucket
// and the importer sanitizes them on the way to central storage. A collector
// that writes the shared bucket directly has to sanitize first, so this module
// applies the same `vpass-json-sanitizer` v1 (`./sanitize`) and stores exactly
// the artifact set central storage holds today:
//
//   card-list.json          the card inventory, names and references replaced
//   select-card.json        the card selection response
//   web-meisai-top.json     the statement-month discovery response
//   months/<yyyymm>/<top|answer>-NNN.json   each statement page
//   manifest.json           the run summary, in its central shape
//   card-identity-binding.json   the card's durable binding token, when the
//                                card tuple passes its checks (ADR 0023, 0029)
//
// No raw envelope, cookie, auth blob or card identify key is written: the
// sanitizer replaces them and refuses output that still carries one. The card
// binding is derived from the raw selection and discovery responses before
// they are sanitized (`./card-binding`); only its token is stored.
//
// One Vpass session visits several cards under one run timestamp. Each card is
// its own run (`<runId>-card-NNN`) and all of them carry the session timestamp
// as `acquisitionSessionRef`, so the cards stay distinguishable instead of
// collapsing into one run whose provenance is lost (G1-16) — the same mapping
// `VPASS_LEGACY_ADAPTER` uses for a legacy re-persist.
import {
  sanitizedEnvelopeBytes,
  sanitizedCreditEnvelopeBytes,
  VPASS_CREDIT_SANITIZER_ID,
  VPASS_CREDIT_SANITIZER_VERSION,
  projectedBenefitEnvelopeBytes,
  VPASS_BENEFIT_PROJECTION_ID,
  VPASS_BENEFIT_PROJECTION_VERSION,
  encodeCanonical,
  VPASS_SANITIZER_ID,
  VPASS_SANITIZER_VERSION,
  VpassSanitizeError,
  type JsonValue,
} from "./sanitize";
import {
  persistRun,
  type PersistArtifact,
  type PersistRunPlan,
  type PersistRunResult,
  type R2BucketLike,
  type TerminalRange,
  type TerminalTransformation,
  type TerminalUnit,
  sha256Hex,
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/index";
import {
  deriveVpassCardBinding,
  VPASS_BINDING_ARTIFACT_KEY,
  VPASS_BINDING_CONTRACT,
  VPASS_BINDING_TRANSFORMER_ID,
  VPASS_BINDING_TRANSFORMER_VERSION,
  type VpassBindingUnavailable,
  type VpassCardBinding,
} from "./card-binding";
import type { LoginReadCode } from "../../../packages/collection/src/recludat-login";
import { providerCount } from "./provider-count";
import { logStatementCountDiagnostic } from "./statement-count-diagnostic";
import { isFinalizedHeaderRow } from "./statement-rows";

export const SOURCE = "vpass";
/** `collector-<collector id>`: the producer the Processor's route for this source names (ADR 0014). */
export const PRODUCER = "collector-vpass";
/** The schema version central storage records for a card-scoped Vpass run. */
const VPASS_CARD_SCHEMA_VERSION = "vpass-worker-card-v1";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const MONTH = /^\d{6}$/u;

interface VpassPageCapture {
  readonly kind: "top" | "answer";
  readonly index: number;
  readonly rawJson: string;
}

export interface VpassMonthCapture {
  readonly pages: readonly VpassPageCapture[];
  readonly transactionCount: number;
}

/** What one finished card collection knows, before anything is stored. */
export interface VpassCardRun {
  /** The acquisition session's run id: one timestamp, several cards. */
  readonly sessionRunId: string;
  /** `card-NNN`, this card's unit inside the session. */
  readonly cardLabel: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly cardListRawJson: string;
  readonly selectCardRawJson: string;
  readonly webMeisaiTopRawJson: string;
  readonly months: Readonly<Record<string, VpassMonthCapture>>;
  /**
   * Set when an operation requested this run (unified plan 02 §5). U08
   * dispatches collection operations; the cron and the admin trigger leave
   * both undefined.
   */
  readonly operationId?: string;
  readonly attemptId?: string;
}

/** A card or session that ended without a stored artifact. */
export interface VpassFailedRun {
  readonly sessionRunId: string;
  /** `card-NNN`, or `run` when the session failed before a card was selected. */
  readonly unitKey: string;
  /**
   * `credit` for a card's daily credit snapshot run
   * (`<session>-credit-card-NNN`, ADR 0105); a statement run otherwise.
   * Either way the run names the session as its acquisition session.
   */
  readonly runKind?: "statement" | "credit";
  readonly startedAt: string;
  readonly failedAt: string;
  /** The login could not be read, so nothing was asked of Vpass (ADR 0160). */
  readonly loginError?: LoginReadCode;
  readonly operationId?: string;
  readonly attemptId?: string;
}

export interface SharedRunOutcome {
  readonly result: PersistRunResult;
  readonly artifactCount: number;
  /** A card run only: `bound`, or the closed code of why no binding was stored. */
  readonly binding?: "bound" | VpassBindingUnavailable;
  /** A card run only: the card unit's coverage code (ADR 0023 option 8). */
  readonly coverage?: VpassCardCoverage;
  readonly coverageCounts?: {
    readonly monthCount: number;
    readonly completeMonthCount: number;
    readonly unverifiedMonthCount: number;
    readonly shortMonthCount: number;
    readonly excessMonthCount: number;
  };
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

function identifier(value: string | undefined, code: string): string | undefined {
  if (value === undefined) return undefined;
  if (!IDENTIFIER.test(value)) throw new Error(code);
  return value;
}

function pageArtifactKey(month: string, page: VpassPageCapture): string {
  return `months/${month}/${page.kind}-${String(page.index).padStart(3, "0")}.json`;
}

/** One planned artifact; the run's own manifest passes no unit (ADR 0021). */
async function artifactOf(
  artifactKey: string,
  bytes: Uint8Array,
  role: string,
  unitKey?: string,
): Promise<PersistArtifact> {
  return {
    artifactKey,
    sha256: await sha256Hex(bytes),
    byteSize: bytes.byteLength,
    mediaType: "application/json",
    role,
    ...(unitKey === undefined ? {} : { unitKey }),
    body: { kind: "bytes", bytes },
  };
}

/** Every stored object is the sanitizer's output; the provider bytes that
 * carried the session were deliberately not retained. */
function redaction(artifactKey: string): TerminalTransformation {
  return {
    transformationId: `redacted:${artifactKey.replaceAll("/", ":")}`,
    stepKind: "redacted",
    transformerId: VPASS_SANITIZER_ID,
    transformerVersion: VPASS_SANITIZER_VERSION,
    inputArtifactKeys: [],
    outputArtifactKey: artifactKey,
  };
}

/**
 * Whether a month was captured whole, as a closed code (ADR 0023 option 8,
 * ADR 0026). `complete` only when the rows the stored pages carry, less a
 * finalized page's header rows, equal the row count the provider stated for
 * the month; anything else is a reason the card unit is `partial`, never a
 * count to adjust.
 */
type VpassMonthCoverage = "complete" | "stated_total_unverified" | "stated_total_mismatch";
/** The card unit's coverage: `complete`, or the first reason it is not. */
type VpassCardCoverage = VpassMonthCoverage | "statement_months_absent";

interface MonthCheck {
  /** The rows compared with the stated total. */
  readonly countedRows: number;
  /** Finalized header rows (`45`, `4C`) left out of `countedRows`; 0 on a customized page. */
  readonly excludedHeaderRows: number;
  readonly statedTotal: number | null;
  readonly coverage: VpassMonthCoverage;
}

function objectField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Compare a month's captured rows with the provider's stated total, read from
 * the raw pages the walk kept. A finalized statement page
 * (`WebMeisaiTopDisplayServiceBean`) states `webMeisaiTopK3Vo.allCnt`; a
 * customized page (`CustomizedMeisaiAnsDisplayServiceBean`) states `total`.
 * The rows are the pages' `meisaiList` entries, except that on a finalized
 * page the two header kinds `45` and `4C` are not counted (`allCnt` does not
 * count them: ADR 0023's 2026-11-19 amendment, the owner's decision D1); they
 * are recorded as `excludedHeaderRows`. Every other entry is counted, an
 * unrecognized one included, so a row kind nobody has observed is never
 * dropped here (the parser refuses it). A customized page's rows are all
 * counted. The stated total is the last one the pages carry, which is the
 * value the walk itself stopped on; a page that carries the field unparsable
 * leaves the month unverified. Nothing else is inferred from the count.
 */
function monthCheck(capture: VpassMonthCapture): MonthCheck {
  let countedRows = 0;
  let excludedHeaderRows = 0;
  let statedTotal: number | null = null;
  let readable = true;
  for (const page of capture.pages) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(page.rawJson);
    } catch {
      readable = false;
      continue;
    }
    const content = objectField(objectField(parsed, "body"), "content");
    const finalized = objectField(content, "WebMeisaiTopDisplayServiceBean");
    const customized = objectField(content, "CustomizedMeisaiAnsDisplayServiceBean");
    const bean = finalized ?? customized;
    const rows = objectField(bean, "meisaiList");
    // Header rows are left out only of rows read from the finalized bean: a
    // `WebMeisaiTopDisplayServiceBean` that is present but `null` leaves the
    // customized bean's rows all counted.
    const finalizedRows = finalized !== undefined && bean === finalized;
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (finalizedRows && isFinalizedHeaderRow(row)) excludedHeaderRows += 1;
        else countedRows += 1;
      }
    }
    const stated =
      finalized !== undefined
        ? objectField(objectField(finalized, "webMeisaiTopK3Vo"), "allCnt")
        : objectField(customized, "total");
    if (stated !== undefined && stated !== null) {
      statedTotal = providerCount(stated);
      if (statedTotal === null) readable = false;
    }
  }
  const coverage: VpassMonthCoverage =
    !readable || statedTotal === null
      ? "stated_total_unverified"
      : countedRows === statedTotal
        ? "complete"
        : "stated_total_mismatch";
  return {
    countedRows,
    excludedHeaderRows,
    statedTotal: readable ? statedTotal : null,
    coverage,
  };
}

/** The card unit's coverage: `complete` only when every walked month is. */
function cardCoverage(checks: readonly MonthCheck[]): VpassCardCoverage {
  if (checks.length === 0) return "statement_months_absent";
  return (
    checks.find((check) => check.coverage === "stated_total_mismatch")?.coverage ??
    checks.find((check) => check.coverage === "stated_total_unverified")?.coverage ??
    "complete"
  );
}

/** The run summary in the shape central storage records it. */
function manifestBytes(
  run: VpassCardRun,
  months: readonly string[],
  checks: readonly MonthCheck[],
  coverage: VpassCardCoverage,
): Uint8Array {
  const summary: Record<string, JsonValue> = {};
  let pageCount = 0;
  let transactionCount = 0;
  for (const [index, month] of months.entries()) {
    const capture = run.months[month]!;
    const check = checks[index]!;
    summary[month] = {
      pages: capture.pages.length,
      transactions: capture.transactionCount,
      countedRows: check.countedRows,
      excludedHeaderRows: check.excludedHeaderRows,
      statedTotal: check.statedTotal,
      coverage: check.coverage,
    };
    pageCount += capture.pages.length;
    transactionCount += capture.transactionCount;
  }
  return encodeCanonical({
    schemaVersion: VPASS_CARD_SCHEMA_VERSION,
    source: SOURCE,
    runId: run.sessionRunId,
    card: run.cardLabel,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    status: "success",
    coverage,
    monthCount: months.length,
    pageCount,
    transactionCount,
    months: summary,
  });
}

/**
 * The binding artifact (ADR 0023): the token and the derivation that made it,
 * never the tuple (ADR 0029 permits storing the tuple; that is a later change).
 * The format is the importer's `vpass-card-identity-binding-json` version 1
 * without the fields that named the importer's private source objects
 * (snapshot and manifest digests, the storage-key fingerprint) and without a
 * key version, since the v2 derivation has no key: `schemaVersion` names it.
 */
function bindingBytes(run: VpassCardRun, token: string): Uint8Array {
  return encodeCanonical({
    schemaVersion: VPASS_BINDING_CONTRACT,
    accountIdentity: token,
    sourceSession: run.sessionRunId,
    sourceNamespace: VPASS_CARD_SCHEMA_VERSION,
    sourceCardOrdinal: run.cardLabel,
    checks: { selectedCardDescriptor: true, selectionDiscoveryCardCode: true },
  });
}

/** The binding was read out of the selection and discovery responses, which
 * are stored only redacted, so the step names no input artifact and the
 * Processor records `source_bytes_not_available` (ADR 0021). */
function bindingExtraction(): TerminalTransformation {
  return {
    transformationId: `extracted:${VPASS_BINDING_ARTIFACT_KEY}`,
    stepKind: "extracted",
    transformerId: VPASS_BINDING_TRANSFORMER_ID,
    transformerVersion: VPASS_BINDING_TRANSFORMER_VERSION,
    inputArtifactKeys: [],
    outputArtifactKey: VPASS_BINDING_ARTIFACT_KEY,
  };
}

/**
 * Build the persist plan for one finished card. Pure apart from hashing.
 *
 * With a selection and discovery that carry a consistent card tuple, the run
 * also holds the card's durable binding: a second `card` unit keyed by the
 * token with exactly one `card-identity-binding.json` (ADR 0023, ADR 0029).
 * Otherwise the run is the same card run with no binding.
 */
export async function vpassCardRunPlan(run: VpassCardRun): Promise<PersistRunPlan> {
  return planFor(run, await deriveVpassCardBinding(run));
}

async function planFor(run: VpassCardRun, binding: VpassCardBinding): Promise<PersistRunPlan> {
  const months = Object.keys(run.months).sort();
  for (const month of months) {
    if (!MONTH.test(month)) throw new Error("vpass_month_invalid");
  }
  const unitKey = run.cardLabel;
  const artifacts: PersistArtifact[] = [
    await artifactOf(
      "card-list.json",
      sanitizedEnvelopeBytes(run.cardListRawJson, "card_list_json_invalid", true),
      "sanitized_provider_capture",
      unitKey,
    ),
    await artifactOf(
      "select-card.json",
      sanitizedEnvelopeBytes(run.selectCardRawJson, "card_selection_json_invalid"),
      "sanitized_provider_capture",
      unitKey,
    ),
    await artifactOf(
      "web-meisai-top.json",
      sanitizedEnvelopeBytes(run.webMeisaiTopRawJson, "month_discovery_json_invalid"),
      "sanitized_provider_capture",
      unitKey,
    ),
  ];
  for (const month of months) {
    for (const page of run.months[month]!.pages) {
      artifacts.push(
        await artifactOf(
          pageArtifactKey(month, page),
          sanitizedEnvelopeBytes(page.rawJson, "statement_page_json_invalid"),
          // A statement page is the sanitizer's output, like the three
          // envelopes above: CORE seals a provider role only with `decrypted`
          // or `extracted` steps, so a `provider_response` carrying this
          // `redacted` step could never be sealed (ADR 0021).
          "sanitized_provider_capture",
          unitKey,
        ),
      );
    }
  }
  const transformations: TerminalTransformation[] = artifacts.map((artifact) =>
    redaction(artifact.artifactKey),
  );
  const checks = months.map((month) => monthCheck(run.months[month]!));
  const coverage = cardCoverage(checks);
  const summary = manifestBytes(run, months, checks, coverage);
  // The card run's manifest belongs to the run and names no unit (ADR 0021).
  const cardArtifactCount = artifacts.length;
  artifacts.push(await artifactOf("manifest.json", summary, "collector_manifest"));
  // The binding lives in its own unit, keyed by the token, so the trusted
  // binding view reads the token as it read the importer's binding unit.
  const bindingUnits: TerminalUnit[] = [];
  if (binding.status === "derived") {
    artifacts.push(
      await artifactOf(
        VPASS_BINDING_ARTIFACT_KEY,
        bindingBytes(run, binding.token),
        "collector_derived",
        binding.token,
      ),
    );
    transformations.push(bindingExtraction());
    bindingUnits.push({
      unitKey: binding.token,
      unitKind: "card",
      artifactCount: 1,
      coverageStatus: "complete",
    });
  }

  // A card exposes a rolling window of statement months, so even a fully
  // successful run is not a claim about the card's whole history.
  const ranges: TerminalRange[] =
    months.length === 0
      ? []
      : [
          {
            rangeKey: "statement-months",
            rangeKind: "declared_coverage",
            precision: "month",
            basis: "manifest",
            startValue: `${months[0]!.slice(0, 4)}-${months[0]!.slice(4)}`,
            endValue: `${months.at(-1)!.slice(0, 4)}-${months.at(-1)!.slice(4)}`,
            unitKey,
          },
        ];
  const operationId = identifier(run.operationId, "shared_operation_id_invalid");
  return {
    run: {
      source: SOURCE,
      producer: PRODUCER,
      producerVersion: VPASS_CARD_SCHEMA_VERSION,
      runId: `${run.sessionRunId}-${unitKey}`,
      attemptId: identifier(run.attemptId, "shared_attempt_id_invalid") ?? run.sessionRunId,
      ...(operationId === undefined ? {} : { operationId }),
      acquisitionSessionRef: run.sessionRunId,
      requestedScope: {
        scopeKind: "full_snapshot",
        startValue: null,
        endValue: null,
        unitKeys: [unitKey],
      },
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      providerOutcome: "success",
      coverageStatus: "partial",
      persistenceComplete: true,
      units: [
        {
          unitKey,
          unitKind: "card",
          artifactCount: cardArtifactCount,
          // The card unit is `complete` only when every statement month the
          // provider listed was walked and each month's counted rows (a
          // finalized page's `45` and `4C` header rows left out) equal the
          // row count the provider stated for it (ADR 0023 option 8 and its
          // 2026-11-19 amendment, ADR 0026). Otherwise it is `partial`,
          // registration records a `partial` unit report and a `partial`
          // fetch run, and neither
          // identity nor the trusted binding reads the run, so nothing
          // binds; the reason is the closed `coverage` code in
          // `manifest.json` and in the persist diagnostic. The rolling
          // window of months stays on the run's `coverageStatus` and on the
          // `statement-months` range.
          coverageStatus: coverage === "complete" ? "complete" : "partial",
        },
        ...bindingUnits,
      ],
      ranges,
      reports: [
        { reportRef: "terminal", reportKind: "terminal", scope: "run", outcome: "success" },
      ],
      transformations,
    },
    artifacts,
  };
}

/**
 * The plan for a card or session that ended without an artifact. It persists
 * no object at all, so the failure cannot read downstream like an observation
 * of zero (G1-09), and it carries a machine code rather than the provider's
 * message.
 */
function vpassFailedRunPlan(run: VpassFailedRun): PersistRunPlan {
  const safeErrorCode = run.loginError ?? "collector_failed";
  const operationId = identifier(run.operationId, "shared_operation_id_invalid");
  const runPrefix = run.runKind === "credit" ? `${run.sessionRunId}-credit` : run.sessionRunId;
  return {
    run: {
      source: SOURCE,
      producer: PRODUCER,
      producerVersion: VPASS_CARD_SCHEMA_VERSION,
      runId: `${runPrefix}-${run.unitKey}`,
      attemptId: identifier(run.attemptId, "shared_attempt_id_invalid") ?? run.sessionRunId,
      ...(operationId === undefined ? {} : { operationId }),
      acquisitionSessionRef: run.sessionRunId,
      requestedScope: {
        scopeKind: "full_snapshot",
        startValue: null,
        endValue: null,
        unitKeys: [run.unitKey],
      },
      startedAt: run.startedAt,
      completedAt: run.failedAt,
      providerOutcome: "failed",
      coverageStatus: "unknown",
      persistenceComplete: true,
      safeErrorCode,
      units: [
        {
          unitKey: run.unitKey,
          unitKind: run.unitKey === "run" ? "session" : "card",
          artifactCount: 0,
          coverageStatus: "unknown",
          safeErrorCode,
        },
      ],
      ranges: [],
      reports: [
        {
          reportRef: "terminal",
          reportKind: "terminal",
          scope: "run",
          outcome: "failed",
          safeErrorCode,
        },
        // The card's credit answer was not read; its scope still answers.
        ...(run.runKind === "credit"
          ? [
              usageCheckReport("installment-balance", "unreadable", run.unitKey),
              usageCheckReport("cashing-balance", "unreadable", run.unitKey),
              usageCheckReport("cashback-balance", "unreadable", run.unitKey),
            ]
          : []),
      ],
      transformations: [],
    },
    artifacts: [],
  };
}

async function persist(bucket: R2BucketLike, plan: PersistRunPlan): Promise<SharedRunOutcome> {
  const result = await persistRun(bucket, plan);
  return { result, artifactCount: plan.artifacts.length };
}

/**
 * Persist one finished card into the shared bucket. The terminal is written
 * last by the helper; a failed put returns `incomplete` with a checkpoint and
 * no terminal, which the caller must not report as a completed run (G1-01).
 */
export async function persistCardRun(
  bucket: R2BucketLike,
  run: VpassCardRun,
): Promise<SharedRunOutcome> {
  const binding = await deriveVpassCardBinding(run);
  const outcome = await persist(bucket, await planFor(run, binding));
  logStatementCountDiagnostic(run.months);
  const months = Object.keys(run.months).sort();
  const checks = months.map((month) => monthCheck(run.months[month]!));
  return {
    ...outcome,
    binding: binding.status === "derived" ? "bound" : binding.code,
    coverage: cardCoverage(checks),
    coverageCounts: {
      monthCount: checks.length,
      completeMonthCount: checks.filter((c) => c.coverage === "complete").length,
      unverifiedMonthCount: checks.filter((c) => c.coverage === "stated_total_unverified").length,
      shortMonthCount: checks.filter(
        (c) =>
          c.coverage === "stated_total_mismatch" &&
          c.statedTotal !== null &&
          c.countedRows < c.statedTotal,
      ).length,
      excessMonthCount: checks.filter(
        (c) =>
          c.coverage === "stated_total_mismatch" &&
          c.statedTotal !== null &&
          c.countedRows > c.statedTotal,
      ).length,
    },
  };
}

/** Persist the terminal of a card or session that collected nothing. */
export async function persistFailedRun(
  bucket: R2BucketLike,
  run: VpassFailedRun,
): Promise<SharedRunOutcome> {
  return persist(bucket, vpassFailedRunPlan(run));
}

export function sharedRunPersisted(outcome: SharedRunOutcome): boolean {
  return outcome.result.outcome === "persisted" || outcome.result.outcome === "already_persisted";
}

/** Safe, code-only diagnostics for a persist attempt: no provider text, no
 * amounts, no bodies. */
export function sharedRunDiagnostic(
  runId: string,
  unitKey: string,
  outcome: SharedRunOutcome,
): Record<string, unknown> {
  const result = outcome.result;
  return {
    event: "vpass-shared-collection",
    runId,
    unitKey,
    persistence: result.outcome,
    artifactCount: outcome.artifactCount,
    ...(outcome.binding === undefined ? {} : { binding: outcome.binding }),
    ...(outcome.coverage === undefined ? {} : { coverage: outcome.coverage }),
    coverageStatus: outcome.coverage === undefined ? "unknown" : "partial",
    coverageReason: outcome.coverage === undefined ? "collection-unavailable" : "rolling-window",
    ...(outcome.coverageCounts === undefined ? {} : { coverageCounts: outcome.coverageCounts }),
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

/** Cashing debt fields of `authoriShokaiVo`; the page hides their rows for a card without cashing. */
const CASHING_FIELDS = [
  "cashingBalance",
  "cashingOnceBalance",
  "cashingRevoBalance",
  "overseasCashingBalance",
] as const;

/**
 * Whether the available-credit page shows a debt whose exact amount Kogane
 * does not collect (ADR 0152): installments, which it states only in steps of
 * 1,000 JPY, and cashing, whose rows are not published. A hidden row's zero is
 * no balance (ADR 0105), but a card with no such debt has nothing to collect.
 * A debt under 1,000 JPY may read as zero.
 */
function creditUsage(authoriRawJson: string, fields: readonly string[]): UsageCheckResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(authoriRawJson);
  } catch {
    return "unreadable";
  }
  const bean = objectField(
    objectField(objectField(parsed, "body"), "content"),
    "AuthoriShokaiDisplayServiceBean",
  );
  const vo = objectField(bean, "authoriShokaiVo");
  const values = fields.map((field) => objectField(vo, field));
  if (
    objectField(objectField(parsed, "header"), "loginFlg") !== true ||
    objectField(vo, "dataNotFindFlag") !== false ||
    !values.every((value) => typeof value === "string" && /^[+-]?\d{1,16}$/u.test(value))
  )
    return "unreadable";
  return values.every((value) => /^[+-]?0+$/u.test(value as string)) ? "unused" : "in_use";
}

/** One card's answers of the daily credit read. */
export interface VpassCreditAnswers {
  readonly authori: string;
  readonly revo: string;
  /** The cashback balance answer: it serves its usage check only and is not stored. */
  readonly cashback?: string | undefined;
  /** The card settings answer with the yearly benefit meter; absent when it was not read. */
  readonly benefit?: string | undefined;
}

const CASHBACK_FIELDS = ["balanceAllKingaku", "balanceVpKingaku", "balanceOtherKingaku"] as const;

/**
 * Whether the card has a cashback balance carried over to its next bills
 * (キャッシュバック繰越残高, ADR 0152): Kogane does not collect it. `undefined`
 * is an answer the run did not get, and one that can't be tied to the run's
 * card says nothing about it.
 */
async function cashbackUsage(
  run: VpassCardRun,
  binding: VpassCardBinding,
  rawJson: string | undefined,
): Promise<UsageCheckResult> {
  if (rawJson === undefined || binding.status !== "derived") return "unreadable";
  const answered = await deriveVpassCardBinding({ ...run, webMeisaiTopRawJson: rawJson });
  if (answered.status !== "derived" || answered.token !== binding.token) return "unreadable";
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return "unreadable";
  }
  const bean = objectField(
    objectField(objectField(parsed, "body"), "content"),
    "VmValueShokaiDisplayServiceBean",
  );
  const values = CASHBACK_FIELDS.map((field) => objectField(bean, field));
  if (objectField(objectField(parsed, "header"), "loginFlg") !== true) return "unreadable";
  if (!values.every((value) => typeof value === "string" && /^\d[\d,]{0,20}$/u.test(value)))
    return "unreadable";
  return values.every((value) => /^0+$/u.test(value as string)) ? "unused" : "in_use";
}

const BENEFIT_ARTIFACT_KEY = "credit/benefit.json";

/** Why a credit run has no benefit capture. */
export type VpassBenefitFailure = "not_read" | "card_mismatch" | "answer_invalid";

/**
 * The benefit capture of the same card, or why there is none: an answer that
 * names another card or has no meter object must not cost the card its credit
 * snapshot, so the caller reports the missing capture instead.
 */
async function benefitArtifact(
  run: VpassCardRun,
  binding: VpassCardBinding,
  rawJson: string | undefined,
): Promise<PersistArtifact | VpassBenefitFailure> {
  if (rawJson === undefined) return "not_read";
  if (binding.status === "derived") {
    const answered = await deriveVpassCardBinding({ ...run, webMeisaiTopRawJson: rawJson });
    if (answered.status !== "derived" || answered.token !== binding.token) return "card_mismatch";
  }
  try {
    return await artifactOf(
      BENEFIT_ARTIFACT_KEY,
      projectedBenefitEnvelopeBytes(rawJson),
      "sanitized_provider_capture",
      run.cardLabel,
    );
  } catch (error) {
    if (error instanceof VpassSanitizeError) return "answer_invalid";
    throw error;
  }
}

/** An independent per-card daily snapshot run, preserving the existing binding contract. */
export async function vpassCreditRunPlan(
  run: VpassCardRun,
  credit: VpassCreditAnswers,
): Promise<{ readonly plan: PersistRunPlan; readonly benefitFailure: VpassBenefitFailure | null }> {
  const binding = await deriveVpassCardBinding(run);
  if (binding.status === "derived") {
    for (const rawJson of [credit.authori, credit.revo]) {
      const responseBinding = await deriveVpassCardBinding({
        ...run,
        webMeisaiTopRawJson: rawJson,
      });
      if (responseBinding.status !== "derived" || responseBinding.token !== binding.token)
        throw new Error("credit_binding_mismatch");
    }
  }
  const base = await planFor({ ...run, months: {} }, binding);
  const snapshots = await Promise.all([
    artifactOf(
      "credit/authori.json",
      sanitizedCreditEnvelopeBytes(credit.authori, "credit_json_invalid"),
      "sanitized_provider_capture",
      run.cardLabel,
    ),
    artifactOf(
      "credit/revo.json",
      sanitizedCreditEnvelopeBytes(credit.revo, "revo_json_invalid"),
      "sanitized_provider_capture",
      run.cardLabel,
    ),
  ]);
  const captured = await benefitArtifact(run, binding, credit.benefit);
  const benefit = typeof captured === "string" ? null : captured;
  const artifacts = base.artifacts.filter((artifact) => artifact.artifactKey !== "manifest.json");
  artifacts.push(...snapshots, ...(benefit === null ? [] : [benefit]));
  artifacts.push(
    await artifactOf(
      "manifest.json",
      encodeCanonical({
        schemaVersion: "vpass-credit-snapshot-v1",
        source: SOURCE,
        card: run.cardLabel,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        reportedAuthoriPrecisionJPY: 1000,
        reportedRevolvingPrecisionJPY: 1,
      }),
      "collector_manifest",
    ),
  );
  const plan: PersistRunPlan = {
    artifacts,
    run: {
      ...base.run,
      producerVersion: "vpass-credit-snapshot-v1",
      runId: `${run.sessionRunId}-credit-${run.cardLabel}`,
      acquisitionSessionRef: run.sessionRunId,
      coverageStatus: "complete",
      reports: [
        ...base.run.reports,
        usageCheckReport(
          "installment-balance",
          creditUsage(credit.authori, ["divisionBalance"]),
          run.cardLabel,
        ),
        usageCheckReport(
          "cashing-balance",
          creditUsage(credit.authori, CASHING_FIELDS),
          run.cardLabel,
        ),
        usageCheckReport(
          "cashback-balance",
          await cashbackUsage(run, binding, credit.cashback),
          run.cardLabel,
        ),
      ],
      units: base.run.units.map((unit) =>
        unit.unitKey === run.cardLabel
          ? {
              ...unit,
              artifactCount: benefit === null ? 5 : 6,
              coverageStatus: "complete" as const,
            }
          : unit,
      ),
      transformations: [
        ...base.run.transformations,
        ...snapshots.map((artifact) => ({
          ...redaction(artifact.artifactKey),
          transformerId: VPASS_CREDIT_SANITIZER_ID,
          transformerVersion: VPASS_CREDIT_SANITIZER_VERSION,
        })),
        ...(benefit === null
          ? []
          : [
              {
                ...redaction(benefit.artifactKey),
                transformerId: VPASS_BENEFIT_PROJECTION_ID,
                transformerVersion: VPASS_BENEFIT_PROJECTION_VERSION,
              },
            ]),
      ],
    },
  };
  return { plan, benefitFailure: typeof captured === "string" ? captured : null };
}

export async function persistCreditRun(
  bucket: R2BucketLike,
  run: VpassCardRun,
  credit: VpassCreditAnswers,
): Promise<{
  readonly result: PersistRunResult;
  readonly benefitFailure: VpassBenefitFailure | null;
}> {
  const { plan, benefitFailure } = await vpassCreditRunPlan(run, credit);
  return { result: await persistRun(bucket, plan), benefitFailure };
}
