// Money Forward ME → the shared DATA bucket (unified plan 03, U09).
//
// The legacy path stores each captured page in the per-source bucket and the
// importer forwards those bytes to central storage unchanged; only the
// collector manifest is normalized on the way (free-text failure messages are
// replaced by their codes). Shared mode therefore stores the same page bytes
// under content-addressed keys and writes the same normalization into the
// manifest artifact, so the evidence is identical and no response that
// carried a session ever reaches the shared bucket unredacted — the pages the
// collector keeps are the logged-in HTML it already considered safe to store,
// and request headers and credentials are never part of an artifact.
//
// Nothing here contacts a provider: it maps a finished run onto a persist
// plan and lets `persistRun` write the terminal last.
import type { ReadRange } from "../../../packages/collection/src/read-range";
import type { CollectionFailure, CollectionManifest, RawArtifact, StoredArtifact } from "./types";
import {
  moneyForwardAccountIdentities,
  type MoneyForwardAccountIdentities,
  type MoneyForwardIdentityUnavailable,
} from "./account-identity";
import { bankProductReports } from "./usage-check";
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
  type TerminalUnit,
  sha256Hex,
} from "../../../packages/collection/src/index";

export const SOURCE = "moneyforward-me";
/** `collector-<collector id>`: the producer the Processor's route for this source names (ADR 0014). */
export const PRODUCER = "collector-moneyforward-me";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
/** `account-NN-month-YYYY-MM.html`, the collector's own filename grammar. */
const MONTHLY_FRAGMENT = /^account-(\d{2})-month-(\d{4}-\d{2})\.html$/u;
const ACCOUNT_DETAIL = /^account-detail-(\d{2})\.html$/u;
const ASSET_HISTORY = /^account-(\d{2})-asset-history\.js$/u;

export interface SharedRunInput {
  readonly schemaVersion: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly status: CollectionManifest["status"];
  /** Which months the run asked for (ADR 0158); the units' ranges name them. */
  readonly range?: ReadRange;
  /**
   * Set only from a finished collection; absent, never 0, for a run that
   * stopped before it learned them (INV05).
   */
  readonly accountDetailCount?: number;
  readonly monthlyFragmentCount?: number;
  readonly artifacts: readonly RawArtifact[];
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
  /** `derived`, or the closed code saying why the units stayed positional (ADR 0027). */
  readonly identity: MoneyForwardIdentityState;
}

export type MoneyForwardIdentityState = "derived" | MoneyForwardIdentityUnavailable;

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
 * The positional account a captured page belongs to, or null for the run-wide
 * index. This is the collector's filename grammar, not identity: it is the
 * unit key only when the run has no account identity (ADR 0027).
 */
export function artifactUnitKey(filename: string): string | null {
  const monthly = MONTHLY_FRAGMENT.exec(filename);
  if (monthly) return `account-${monthly[1]!}`;
  const detail = ACCOUNT_DETAIL.exec(filename) ?? ASSET_HISTORY.exec(filename);
  return detail ? `account-${detail[1]!}` : null;
}

function artifactMonth(filename: string): string | null {
  return MONTHLY_FRAGMENT.exec(filename)?.[2] ?? null;
}

/** Only join adjacent captured months; a missing fragment is never covered by an envelope. */
function capturedMonthRanges(unitKey: string, months: readonly string[]): TerminalRange[] {
  const segments: { start: string; end: string }[] = [];
  let previousIndex = -1;
  for (const month of [...new Set(months)].sort()) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(month)) throw new Error("shared_month_invalid");
    const index = Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
    const previous = segments.at(-1);
    if (previous !== undefined && index === previousIndex + 1) previous.end = month;
    else segments.push({ start: month, end: month });
    previousIndex = index;
  }
  return segments.map((segment) => ({
    // Preserve the existing key for one contiguous range. Split ranges name
    // their own start month, so they remain unique and independent of order.
    rangeKey: `months-${unitKey}${segments.length === 1 ? "" : `-${segment.start}`}`,
    rangeKind: "declared_coverage",
    precision: "month",
    basis: "manifest",
    startValue: segment.start,
    endValue: segment.end,
    unitKey,
  }));
}

function coverage(status: CollectionManifest["status"]): CoverageStatus {
  if (status === "success") return "complete";
  return status === "partial" ? "partial" : "unknown";
}

function safeErrorCode({ status, failures }: SharedRunInput): string | undefined {
  if (status === "success") return undefined;
  // Why the vault did not sign (ADR 0160): nothing was collected then.
  const unread = failures.find(({ errorType }) => errorType === "LoginReadFailure");
  if (unread) return unread.failureCode;
  return status === "partial" ? "collector_partial" : "collector_failed";
}

function identifier(value: string | undefined, code: string): string | undefined {
  if (value === undefined) return undefined;
  if (!IDENTIFIER.test(value)) throw new Error(code);
  return value;
}

/**
 * The collector manifest as central storage receives it: the failure message
 * is the failure code (`normalizeMoneyForwardManifestForCentral`), and each
 * artifact names the content-addressed object that was written rather than a
 * per-source bucket path that shared mode never creates.
 */
function manifestBytes(input: SharedRunInput, stored: readonly StoredArtifact[]): Uint8Array {
  const manifest: CollectionManifest = {
    schemaVersion: input.schemaVersion,
    source: "moneyforward-me",
    runId: input.runId,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    status: input.status,
    // An unknown count is left out, never written as 0 (INV05).
    ...(input.accountDetailCount === undefined
      ? {}
      : { accountDetailCount: input.accountDetailCount }),
    ...(input.monthlyFragmentCount === undefined
      ? {}
      : { monthlyFragmentCount: input.monthlyFragmentCount }),
    artifacts: [...stored],
    failures: input.failures.map((failure) => ({
      ...failure,
      message: failure.failureCode ?? failure.message,
    })),
  };
  return new TextEncoder().encode(JSON.stringify(manifest));
}

/**
 * Build the persist plan for a finished run. Pure apart from hashing.
 *
 * With a tuple on every account-detail page that passes the importer's checks,
 * each account's unit key is its `moneyforward-account-v2-<64 hex>` identity
 * (ADR 0027, ADR 0029); otherwise the units stay positional (`account-NN`),
 * which the parser rejects.
 */
export async function moneyForwardRunPlan(input: SharedRunInput): Promise<PersistRunPlan> {
  return (await moneyForwardRunPlanWithIdentity(input)).plan;
}

/** The plan and the identity state it was built with (for the diagnostic). */
async function moneyForwardRunPlanWithIdentity(
  input: SharedRunInput,
): Promise<{ plan: PersistRunPlan; identity: MoneyForwardIdentityState }> {
  const outcome: ProviderOutcome = input.status;
  const coverageStatus = coverage(input.status);
  const errorCode = safeErrorCode(input);
  // A failed run keeps no artifact: there is nothing whose persistence could
  // be claimed, and the terminal states the failure on its own (G1-09).
  const sources = outcome === "failed" ? [] : input.artifacts;

  const positionalUnits = new Set<string>();
  for (const artifact of sources) {
    const positional = artifactUnitKey(artifact.filename);
    if (positional !== null) positionalUnits.add(positional.slice("account-".length));
  }
  // A successful run's identities must number its accounts. A success that
  // does not carry the count cannot be checked, so its units stay positional.
  const identities: MoneyForwardAccountIdentities =
    input.status === "success" && input.accountDetailCount === undefined
      ? { status: "unavailable", code: "identity_incomplete" }
      : await moneyForwardAccountIdentities(
          sources,
          positionalUnits,
          input.status === "success" ? input.accountDetailCount : undefined,
        );
  const identity: MoneyForwardIdentityState =
    identities.status === "derived" ? "derived" : identities.code;
  // The unit of a page: its account's identity when the run has one for every
  // account, else the positional key. Never a mix within one run.
  const unitKeyOf = (filename: string): string | null => {
    const positional = artifactUnitKey(filename);
    if (positional === null || identities.status !== "derived") return positional;
    return identities.byOrdinal.get(positional.slice("account-".length))!;
  };

  const artifacts: PersistArtifact[] = [];
  const stored: StoredArtifact[] = [];
  const unitKeys = new Set<string>();
  const monthsByUnit = new Map<string, string[]>();
  for (const artifact of sources) {
    const bytes = new TextEncoder().encode(artifact.body);
    const sha256 = await sha256Hex(bytes);
    const unitKey = unitKeyOf(artifact.filename);
    if (unitKey !== null) unitKeys.add(unitKey);
    const month = artifactMonth(artifact.filename);
    if (unitKey !== null && month !== null) {
      monthsByUnit.set(unitKey, [...(monthsByUnit.get(unitKey) ?? []), month]);
    }
    artifacts.push({
      artifactKey: artifact.filename,
      sha256,
      byteSize: bytes.byteLength,
      mediaType: artifact.mediaType.split(";", 1)[0]!.trim(),
      // Every captured page is the provider's own response; the collector
      // derives nothing and stores no session material with it.
      role: "provider_response",
      ...(unitKey === null ? {} : { unitKey }),
      body: { kind: "bytes", bytes },
    });
    stored.push({
      dataset: artifact.dataset,
      key: objectKey(sha256),
      mediaType: artifact.mediaType,
      sha256,
      bytes: bytes.byteLength,
    });
  }
  if (artifacts.length > 0) {
    const bytes = manifestBytes(input, stored);
    artifacts.push({
      artifactKey: "manifest.json",
      sha256: await sha256Hex(bytes),
      byteSize: bytes.byteLength,
      mediaType: "application/json",
      role: "collector_manifest",
      body: { kind: "bytes", bytes },
    });
  }

  const sortedUnits = [...unitKeys].sort();
  const units: TerminalUnit[] = sortedUnits.map((unitKey) => ({
    unitKey,
    unitKind: "account",
    artifactCount: artifacts.filter((artifact) => artifact.unitKey === unitKey).length,
    coverageStatus,
    ...(errorCode === undefined ? {} : { safeErrorCode: errorCode }),
  }));
  // The months a unit actually returned, as the collector saw them: a
  // declaration of what was captured, never of what the provider holds.
  const ranges = sortedUnits.flatMap((unitKey) =>
    capturedMonthRanges(unitKey, monthsByUnit.get(unitKey) ?? []),
  );
  const reports: TerminalReport[] = [
    {
      reportRef: "terminal",
      reportKind: "terminal",
      scope: "run",
      outcome,
      ...(errorCode === undefined ? {} : { safeErrorCode: errorCode }),
    },
    ...bankProductReports(sources, identities),
  ];

  const operationId = identifier(input.operationId, "shared_operation_id_invalid");
  const sessionRef = identifier(input.acquisitionSessionRef, "shared_session_ref_invalid");
  const plan: PersistRunPlan = {
    run: {
      source: SOURCE,
      producer: PRODUCER,
      producerVersion: input.schemaVersion,
      runId: input.runId,
      attemptId: identifier(input.attemptId, "shared_attempt_id_invalid") ?? input.runId,
      ...(operationId === undefined ? {} : { operationId }),
      ...(sessionRef === undefined ? {} : { acquisitionSessionRef: sessionRef }),
      // A full read asks for whatever the aggregator currently shows, so there
      // is no requested window to state. A run that skipped older months did not
      // ask for a whole snapshot.
      requestedScope: {
        scopeKind: input.range === "recent" ? "unspecified" : "full_snapshot",
        startValue: null,
        endValue: null,
        unitKeys: sortedUnits,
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
      transformations: [],
    },
    artifacts,
  };
  return { plan, identity };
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
  const { plan, identity } = await moneyForwardRunPlanWithIdentity(input);
  const result = await persistRun(bucket, plan);
  return { result, artifactCount: plan.artifacts.length, identity };
}

/** Safe, code-only diagnostics for a persist attempt: no provider text, no
 * amounts, no bodies. */
export function sharedRunDiagnostic(
  input: SharedRunInput,
  outcome: SharedRunOutcome,
): Record<string, unknown> {
  const result = outcome.result;
  return {
    event: "moneyforward-shared-collection",
    runId: input.runId,
    status: input.status,
    ...(input.range === undefined ? {} : { range: input.range }),
    persistence: result.outcome,
    artifactCount: outcome.artifactCount,
    identity: outcome.identity,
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
