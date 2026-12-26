// Sony Bank → the shared DATA bucket (unified plan 03, U09).
//
// The bytes are the ones the legacy path already sends central: the collector
// sanitizes the wallet statements itself (`sanitizeWalletHtml`) and the
// importer forwards every stored object verbatim, so shared mode stores the
// same artifact bodies under content-addressed keys and states the run in a
// `terminal-v1` manifest instead of a per-source manifest object.
//
// Nothing here touches a provider or a credential: it maps an already
// finished run onto a persist plan and lets `persistRun` write the terminal
// last. Before a byte is planned it is re-checked against the invariants the
// importer enforces on the way to central storage (a wallet page that still
// carries a `jsessionid` or a hidden-input value, a JSON payload with a
// credential field), so a sanitizer regression fails the run rather than
// publishing the value (G3-08). A failed run persists no artifact at all, so a run that collected
// nothing stays a failure downstream instead of reading like an observation
// of zero (G1-09). A core run that stopped after some steps finished is
// `partial`: it keeps those steps' artifacts, states the stopped step in its
// manifest and code, and claims no complete coverage (ADR 0099, amendment
// 2026-11-18).
import { manifestFailure } from "./diagnostics";
import { contiguousWalletMonths } from "./wallet-months";
import type {
  CollectionFailure,
  CollectionManifest,
  CoreStep,
  CoreStepOutcome,
  RawArtifact,
  StoredArtifact,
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
  type TerminalRange,
  type TerminalReport,
  type TerminalTransformation,
  type TerminalUnit,
  sha256Hex,
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/index";

export const SOURCE = "sony-bank";
/** `collector-<collector id>`: the producer the Processor's route for this source names (ADR 0014). */
export const PRODUCER = "collector-sony-bank";
/** The redaction step's transformer id; it stayed when the producer took the route's name. */
const REDACTOR_ID = "sony-bank-worker";
/** One credential, one account: the run's only addressable unit. */
const UNIT_KEY = "account";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

export interface SharedRunInput {
  readonly schemaVersion: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly status: CollectionManifest["status"];
  readonly window: { readonly from: string | null; readonly to: string | null };
  readonly transactionCount: number | null;
  readonly artifacts: readonly RawArtifact[];
  readonly failures: readonly CollectionFailure[];
  /** The session's core run, whose overall balance answers the usage check; a supplement's is not. */
  readonly core?: boolean;
  /**
   * Where a core run stopped, when a core step threw (ADR 0099, amendment
   * 2026-11-18). The artifacts are then exactly those of `completed`.
   */
  readonly coreSteps?: CoreStepOutcome;
  /**
   * Set when an operation requested this run (unified plan 02 §5). U08
   * dispatches collection operations; until then the collector's own cron and
   * admin trigger leave both undefined and the run is self-initiated.
   */
  readonly operationId?: string;
  readonly attemptId?: string;
  /** Shared by the per-source runs of one multi-source session (03 §3). */
  readonly acquisitionSessionRef?: string;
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

export interface SharedRunOutcome {
  readonly result: PersistRunResult;
  readonly artifactCount: number;
}

/**
 * The artifact role vocabulary the central contract already uses for Sony
 * Bank, so a terminal registers the same way the importer registered the
 * same bytes.
 */
export function artifactRole(dataset: string): string {
  if (dataset === "delivered-document-pdf") return "provider_export";
  if (dataset === "collection-summary") return "collector_summary";
  if (dataset.startsWith("wallet-history-")) return "sanitized_provider_capture";
  if (dataset.endsWith("-csv")) return "provider_export";
  return "provider_response";
}

function bodyBytes(body: string | ArrayBuffer): Uint8Array {
  return typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
}

function attribute(tag: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = tag.match(
    new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "iu"),
  );
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

/** A hidden input (or the `cc` field) that kept a value is the session or the
 * CSRF material `sanitizeWalletHtml` exists to strip. */
function unsafeHiddenInput(html: string): boolean {
  for (const match of html.matchAll(/<input\b[^>]*>/giu)) {
    const tag = match[0];
    const type = attribute(tag, "type").toLowerCase();
    const name = attribute(tag, "name").toLowerCase();
    if ((type === "hidden" || name === "cc") && attribute(tag, "value") !== "") return true;
  }
  return false;
}

function containsSecretField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsSecretField);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(
    ([key, child]) =>
      /^(loginpwd|password|csrf|debitssobindat|messagecheck)$/iu.test(key) ||
      containsSecretField(child),
  );
}

/**
 * The invariants the central path enforces before it accepts a Sony Bank
 * object (`wallet_html_not_sanitized`, `artifact_secret_field_present` in
 * the importer), checked again on the bytes about to leave the Worker
 * (unified plan 12 §6). `sanitizeWalletHtml` and the collector's own response
 * handling are what make them hold; this is the assertion that a regression
 * fails the run instead of publishing a session id. Throws a stable code,
 * never the offending text.
 */
export function assertCentralSafe(artifact: RawArtifact, bytes: Uint8Array): void {
  if (artifact.dataset === "delivered-document-pdf") {
    if (
      artifact.mediaType !== "application/pdf" ||
      bytes.length < 5 ||
      bytes.length > 1024 * 1024 ||
      new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-"
    )
      throw new Error("artifact_pdf_invalid");
    return;
  }
  if (artifact.dataset.startsWith("wallet-history-")) {
    let html: string;
    try {
      html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("artifact_html_encoding_invalid");
    }
    if (/;jsessionid=/iu.test(html) || unsafeHiddenInput(html)) {
      throw new Error("artifact_html_redaction_invalid");
    }
    return;
  }
  if (artifact.dataset.endsWith("-csv")) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("artifact_json_invalid");
  }
  if (containsSecretField(parsed)) throw new Error("artifact_secret_field_present");
}

function providerOutcome(status: CollectionManifest["status"]): ProviderOutcome {
  return status;
}

/**
 * Coverage describes the requested provider range. An omitted start names
 * provider retention, not independently proved account-opening coverage;
 * a partial run may not claim complete coverage.
 */
function coverage(status: CollectionManifest["status"]): CoverageStatus {
  if (status === "success") return "complete";
  return status === "partial" ? "partial" : "unknown";
}

function safeErrorCode(input: SharedRunInput): string | undefined {
  const { status } = input;
  if (status === "success") return undefined;
  for (const entry of input.failures) {
    const reason = entry.diagnostics?.reason;
    // `LoginReadCode`: the login could not be read (ADR 0160).
    if (reason?.startsWith("login-")) return reason;
    if (
      reason === "realised_gains_invalid" ||
      reason === "realised_gains_csv_invalid" ||
      reason === "document_list_incomplete" ||
      reason === "document_list_invalid" ||
      reason === "document_pdf_invalid" ||
      reason === "history_csv_missing_with_transactions" ||
      reason === "history_csv_count_mismatch" ||
      reason === "history_csv_invalid" ||
      reason === "history_pagination_invalid" ||
      reason === "history_pagination_total_changed" ||
      reason === "history_pagination_length_mismatch" ||
      reason === "history_page_limit_exceeded"
    )
      return reason;
  }
  // A core run kept the steps that finished; without a more specific closed
  // reason, its code names the step that stopped it.
  if (status === "partial" && input.coreSteps !== undefined)
    return CORE_STEP_CODES[input.coreSteps.failed];
  return status === "partial" ? "collector_partial" : "collector_failed";
}

/**
 * The closed code of a core run that stopped at a step, when the failure
 * carries no more specific allowlisted reason. Only the history and WALLET
 * steps can stop a run that already kept an artifact (`gross-balance.json`
 * is the first one), so only those three codes can occur on a `partial` run.
 */
const CORE_STEP_CODES: Readonly<Record<CoreStep, string>> = {
  login: "core_login_failed",
  "gross-balance": "core_gross_balance_failed",
  "monthly-history": "core_monthly_history_failed",
  "retained-history": "core_retained_history_failed",
  wallet: "core_wallet_failed",
};

function walletMonths(artifacts: readonly RawArtifact[]): string[] {
  const keys = artifacts
    .filter((artifact) => artifact.dataset.startsWith("wallet-history-"))
    .map((artifact) => artifact.dataset.slice("wallet-history-".length));
  if (keys.length > 0 && !contiguousWalletMonths(keys)) {
    throw new Error("wallet_month_inventory_invalid");
  }
  return keys.sort().map((key) => `${key.slice(0, 4)}-${key.slice(4)}`);
}

function identifier(value: string | undefined, code: string): string | undefined {
  if (value === undefined) return undefined;
  if (!IDENTIFIER.test(value)) throw new Error(code);
  return value;
}

/** The manifest the run would have written, with central-safe failures and the
 * content-addressed keys the artifacts actually got. */
function manifestBytes(input: SharedRunInput, stored: readonly StoredArtifact[]): Uint8Array {
  const manifest: CollectionManifest = {
    schemaVersion: input.schemaVersion,
    source: "sony-bank",
    runId: input.runId,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    status: input.status,
    window: { from: input.window.from, to: input.window.to },
    transactionCount: input.transactionCount,
    artifacts: [...stored],
    failures: input.failures.map(manifestFailure),
    ...(input.coreSteps === undefined
      ? {}
      : {
          coreSteps: {
            completed: [...input.coreSteps.completed],
            failed: input.coreSteps.failed,
            notAttempted: [...input.coreSteps.notAttempted],
          },
        }),
  };
  return new TextEncoder().encode(JSON.stringify(manifest));
}

/**
 * The canonical file name a history dataset is stored under (`collectHistoryRange`
 * in `src/sony-bank.ts`), or null for any other dataset. The Processor derives
 * an artifact's dataset from this name alone (`ARTIFACT_DATASETS` in
 * `packages/application/src/collection/descriptors.ts`), so the name is what
 * decides whether a parser may ever select the bytes.
 */
function canonicalHistoryFilename(dataset: string): string | null {
  const page = /^((?:yen-history|foreign-history-[a-z]{3})-page-\d{4})$/u.exec(dataset);
  if (page) return `${page[1]!}.json`;
  const csv = /^(yen-history|foreign-history-[a-z]{3})-csv$/u.exec(dataset);
  return csv ? `${csv[1]!}.csv` : null;
}

/**
 * A core run that stopped at a step keeps only what its finished steps
 * produced (ADR 0099, amendment 2026-11-18). In particular a canonical history
 * name (the parser input) appears only once the step that writes it finished,
 * the month window beside a full history keeps its `monthly-` prefix, and no
 * collection summary is written, so nothing in the run reads like a complete collection. The
 * check is on the stored file name, which is what the Processor reads, and
 * the name must be exactly the one its dataset is stored under. A stopped run
 * is never `success`. Throws a stable code, never a name.
 */
function assertStoppedCoreScope(
  status: CollectionManifest["status"],
  steps: CoreStepOutcome,
  artifacts: readonly RawArtifact[],
): void {
  if (status === "success") throw new Error("core_partial_scope_invalid");
  const finished = new Set(steps.completed);
  const retainedPlanned = [...steps.completed, steps.failed, ...steps.notAttempted].includes(
    "retained-history",
  );
  for (const artifact of artifacts) {
    let allowed = false;
    const canonical = canonicalHistoryFilename(artifact.dataset);
    if (artifact.unitKey !== undefined) allowed = false;
    else if (artifact.dataset === "gross-balance")
      allowed = artifact.filename === "gross-balance.json" && finished.has("gross-balance");
    else if (canonical !== null) {
      if (artifact.filename === `monthly-${canonical}`)
        allowed = retainedPlanned && finished.has("monthly-history");
      else if (artifact.filename === canonical)
        allowed = retainedPlanned
          ? finished.has("retained-history")
          : finished.has("monthly-history");
    }
    if (!allowed) throw new Error("core_partial_scope_invalid");
  }
}

/** Every product row the overall balance states: assets 001 to 011, loans 012 to 015. */
const PRODUCT_TYPES: readonly string[] = Array.from({ length: 15 }, (_, index) =>
  String(index + 1).padStart(3, "0"),
);

/** The dashboard's product rows Kogane collects: yen and foreign ordinary deposits. */
const COLLECTED_PRODUCTS: ReadonlySet<unknown> = new Set(["001", "003"]);

/**
 * Funds and FX margin: with neither account opened, their hidden rows always
 * say that no balance was obtained.
 */
const UNOPENED_PRODUCTS: ReadonlySet<unknown> = new Set(["008", "010"]);

/**
 * Whether the overall balance shows a product Kogane does not collect (ADR
 * 0152): a time, installment or structured deposit, a fund, FX or a loan. The
 * bank's page shows the rows whose display flag is `"1"` and no others; the
 * acquisition flag only says whether a shown balance could be read
 * (docs/sources/sony-bank.md, 2026-12-24).
 */
function otherProductUsage(artifacts: readonly RawArtifact[]): UsageCheckResult {
  const body = artifacts.find((artifact) => artifact.dataset === "gross-balance")?.body;
  if (typeof body !== "string") return "unreadable";
  let parsed: Record<string, unknown> | null;
  try {
    parsed = JSON.parse(body) as Record<string, unknown> | null;
  } catch {
    return "unreadable";
  }
  const { assetBalAcTypTyp: assets, loanBalAcTypTyp: loans, errors } = parsed ?? {};
  if (!Array.isArray(assets) || !Array.isArray(loans)) return "unreadable";
  const rows = [
    ...assets.map((row: Record<string, unknown> | null) => ({
      type: row?.["assetGrsBalanceAccountType"],
      shown: row?.["assetItmDispFlg"],
      obtained: row?.["assetAcqRsltFlg"],
      balance: row?.["assetBalance"],
    })),
    ...loans.map((row: Record<string, unknown> | null) => ({
      type: row?.["loanGrsBalanceAccountType"],
      shown: row?.["loanItmDispFlg"],
      obtained: row?.["loanAcqRsltFlg"],
      balance: row?.["loanBalance"],
    })),
  ];
  const products = rows.filter((row) => !COLLECTED_PRODUCTS.has(row.type));
  if (products.some((row) => row.shown === "1")) return "in_use";
  // Only the whole list can say that nothing else is held.
  if (
    !Array.isArray(errors) ||
    errors.length > 0 ||
    rows.length !== PRODUCT_TYPES.length ||
    !PRODUCT_TYPES.every((type) => rows.some((row) => row.type === type))
  )
    return "unreadable";
  return products.every(
    (row) =>
      row.shown === "0" &&
      row.balance === "0" &&
      (row.obtained === "1" || UNOPENED_PRODUCTS.has(row.type)),
  )
    ? "unused"
    : "unreadable";
}

/** Build the persist plan for a finished run. Pure apart from hashing. */
export async function sonyBankRunPlan(input: SharedRunInput): Promise<PersistRunPlan> {
  const outcome = providerOutcome(input.status);
  const coverageStatus = coverage(input.status);
  const errorCode = safeErrorCode(input);
  // A failed run keeps no artifact: there is nothing whose persistence could
  // be claimed, and the terminal states the failure on its own.
  const sources = outcome === "failed" ? [] : input.artifacts;
  if (input.coreSteps !== undefined) assertStoppedCoreScope(input.status, input.coreSteps, sources);

  const artifacts: PersistArtifact[] = [];
  const stored: StoredArtifact[] = [];
  const transformations: TerminalTransformation[] = [];
  for (const artifact of sources) {
    const bytes = bodyBytes(artifact.body);
    // Re-checked here, against the same invariants the central path
    // enforces, before the bytes leave the Worker (G3-08).
    assertCentralSafe(artifact, bytes);
    const sha256 = await sha256Hex(bytes);
    const role = artifactRole(artifact.dataset);
    artifacts.push({
      artifactKey: artifact.filename,
      sha256,
      byteSize: bytes.byteLength,
      mediaType: artifact.mediaType.split(";", 1)[0]!.trim(),
      role,
      unitKey: artifact.unitKey ?? UNIT_KEY,
      body: { kind: "bytes", bytes },
    });
    stored.push({
      dataset: artifact.dataset,
      key: objectKey(sha256),
      mediaType: artifact.mediaType,
      sha256,
      bytes: bytes.byteLength,
    });
    if (role === "sanitized_provider_capture") {
      // Provenance for the wallet statements: the collector redacted them and
      // the provider bytes were deliberately not retained.
      transformations.push({
        transformationId: `redacted:${artifact.filename}`,
        stepKind: "redacted",
        transformerId: REDACTOR_ID,
        transformerVersion: input.schemaVersion,
        inputArtifactKeys: [],
        outputArtifactKey: artifact.filename,
      });
    }
  }
  if (artifacts.length > 0) {
    const bytes = manifestBytes(input, stored);
    artifacts.push({
      artifactKey: "manifest.json",
      sha256: await sha256Hex(bytes),
      byteSize: bytes.byteLength,
      mediaType: "application/json",
      role: "collector_manifest",
      // The run's manifest belongs to the run and names no unit (ADR 0021).
      body: { kind: "bytes", bytes },
    });
  }

  const unitKeys = [...new Set(sources.map((artifact) => artifact.unitKey ?? UNIT_KEY))];
  if (unitKeys.length === 0) unitKeys.push(UNIT_KEY);
  const completeDocuments = new Set(
    sources
      .filter(
        (artifact) =>
          artifact.dataset === "delivered-document-pdf" && artifact.unitKey !== undefined,
      )
      .map((artifact) => artifact.unitKey!),
  );
  const units: TerminalUnit[] = unitKeys.map((unitKey) => ({
    unitKey,
    unitKind: completeDocuments.has(unitKey) ? "document" : "account",
    artifactCount: artifacts.filter((artifact) => artifact.unitKey === unitKey).length,
    coverageStatus: completeDocuments.has(unitKey) ? "complete" : coverageStatus,
    ...(errorCode === undefined || completeDocuments.has(unitKey)
      ? {}
      : { safeErrorCode: errorCode }),
  }));
  const months = walletMonths(sources);
  const ranges: TerminalRange[] = [
    ...(input.window.from === null && input.window.to === null
      ? []
      : [
          {
            rangeKey: "request-window",
            rangeKind: "requested",
            precision: "date",
            basis: "manifest",
            startValue: input.window.from,
            endValue: input.window.to,
          } satisfies TerminalRange,
        ]),
    ...(months.length === 0
      ? []
      : [
          {
            rangeKey: "wallet-months",
            rangeKind: "declared_coverage",
            precision: "month",
            basis: "source",
            startValue: months[0]!,
            endValue: months.at(-1)!,
            unitKey: UNIT_KEY,
          } satisfies TerminalRange,
        ]),
  ];
  const reports: TerminalReport[] = [
    ...[...completeDocuments].map((unitKey): TerminalReport => ({
      reportRef: `${unitKey}-terminal`,
      reportKind: "terminal",
      scope: "unit",
      unitKey,
      outcome: "success",
    })),
    {
      reportRef: "terminal",
      reportKind: "terminal",
      scope: "run",
      outcome,
      ...(errorCode === undefined ? {} : { safeErrorCode: errorCode }),
    },
    ...(input.core ? [usageCheckReport("other-products", otherProductUsage(input.artifacts))] : []),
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
      requestedScope: {
        scopeKind: input.window.from === null ? "full_snapshot" : "date_range",
        startValue: input.window.from,
        endValue: input.window.to,
        unitKeys,
      },
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      providerOutcome: outcome,
      coverageStatus,
      persistenceComplete: true,
      ...(errorCode === undefined ? {} : { safeErrorCode: errorCode }),
      units,
      ranges,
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
  const plan = await sonyBankRunPlan(input);
  const result = await persistRun(bucket, plan);
  return { result, artifactCount: plan.artifacts.length };
}

/**
 * The closed codes `sonyBankRunPlan` refuses a run with. A refused plan writes
 * no terminal, so the code would otherwise reach nothing but the alarm's
 * generic `collection_failed`.
 */
const PLAN_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "artifact_pdf_invalid",
  "artifact_html_encoding_invalid",
  "artifact_html_redaction_invalid",
  "artifact_json_invalid",
  "artifact_secret_field_present",
  "core_partial_scope_invalid",
  "wallet_month_inventory_invalid",
  "shared_operation_id_invalid",
  "shared_session_ref_invalid",
  "shared_attempt_id_invalid",
]);

/** The closed code of an error `persistSharedRun` threw; any other text is never logged. */
export function persistRefusalCode(error: unknown): string {
  return error instanceof Error && PLAN_REFUSAL_CODES.has(error.message)
    ? error.message
    : "persistence_failed";
}

/** Safe, code-only diagnostics for a persist attempt: no keys of provider
 * origin, no amounts, no bodies. */
export function sharedRunDiagnostic(
  input: SharedRunInput,
  outcome: SharedRunOutcome,
): Record<string, unknown> {
  const result = outcome.result;
  return {
    event: "sony-bank-shared-collection",
    runId: input.runId,
    status: input.status,
    persistence: result.outcome,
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
