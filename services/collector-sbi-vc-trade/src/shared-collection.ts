// The shared DATA-bucket write path for the SBI VC Trade collector (U09).
//
// In `shared` mode the session Durable Object persists the run itself: every
// gateway response it already sanitized, plus the collector manifest, written
// content-addressed into DATA with the `terminal-v1` manifest last, by
// `packages/collection`. The upload to `kogane-collector-r2-importer` is then
// skipped, so the Processor reads the collector's own bytes instead of a copy
// (plan 03 §1, G1-15). It also removes the legacy path's deferral: there is no
// service binding in the chain, so a run with many historical pages finishes
// in one invocation instead of being handed to the backfill route.
//
// The bytes are the ones `collectSbiVcTrade` already stripped of `secureKey`
// before the staging write, which is exactly what the importer forwards
// centrally today. The session cookies, the session encryption key, the
// passkey credential and the admin token are never part of a plan: only the
// session *generation* reference reaches the terminal, and that is an opaque
// id minted in the Durable Object, never session material (12 §4).
import {
  persistRun,
  type CoverageStatus,
  type PersistArtifact,
  type PersistRunPlan,
  type ProviderOutcome,
  type R2BucketLike,
  type TerminalRunFields,
  type TerminalTransformation,
  sha256Hex,
} from "../../../packages/collection/src/index";
import type {
  CollectionFailure,
  CollectionManifest,
  CollectionUnit,
  HealthState,
  SharedRunSummary,
  ProviderDocument,
} from "./types";
import { sbiVcUsageChecks, type LendingUse } from "./usage-checks";

export type { SharedRunSummary };

/** `runs/<source>/…` in DATA; the CORE source id is the same string. */
export const SHARED_SOURCE = "sbi-vc-trade";
export const PRODUCER = "collector-sbi-vc-trade";
const MANIFEST_ARTIFACT_KEY = "manifest.json";
const JSON_MEDIA_TYPE = "application/json";
/** The original unit keeps its own completion independent of new evidence. */
const UNIT_KEY = "account";
const FULL_CASHFLOW_UNIT_KEY = "full-cashflows";
const UNIT_KIND = "collection";

const COLLECTOR_DERIVED_ROLE = "collector_derived";
const COLLECTOR_MANIFEST_ROLE = "collector_manifest";

/** The run could not start because the session needs a person, not a retry. */
const HUMAN_REQUIRED_CODE = "human_required_reauth";
/** The session is unhealthy for a reason re-authentication may still fix. */
const SESSION_UNHEALTHY_CODE = "session_unhealthy";

const encoder = new TextEncoder();

/** Local marker, consumed inside the DO before RPC serializes exceptions. */
export class TerminalPersistenceError extends Error {}

/** One already-sanitized gateway response, as it was staged. */
export interface SharedCapture {
  readonly dataset: string;
  readonly body: string | Uint8Array;
  readonly artifactKey?: string;
  readonly document?: ProviderDocument;
}

/** Where the ops API's operation and this attempt enter the terminal (03 §3). */
interface SharedRunIdentity {
  readonly operationId?: string;
  readonly attemptId: string;
  /**
   * The generation of the authenticated session this run used. It links the
   * per-source runs of one acquisition session without putting any session
   * material in the terminal (03 §3, 12 §4).
   */
  readonly acquisitionSessionRef?: string;
}

export interface SharedRunInput {
  readonly manifest: CollectionManifest;
  /** The exact manifest bytes written to the staging bucket. */
  readonly manifestJson: string;
  readonly captures: readonly SharedCapture[];
  readonly identity: SharedRunIdentity;
  /** What the lending and wrap pages answered (usage-checks.ts). */
  readonly lendingUse?: LendingUse;
}

/**
 * One planned artifact. A provider capture belongs to the account unit; the
 * run's own manifest belongs to the run and names no unit, so the unit's
 * `artifactCount` is exactly the artifacts that name it (ADR 0021). Until then
 * the manifest named the unit without being counted, and CORE refused the seal
 * (`run_inventory_incomplete`).
 */
async function artifactOf(options: {
  artifactKey: string;
  bytes: Uint8Array;
  role: string;
  unitKey?: string;
  mediaType?: string;
}): Promise<PersistArtifact> {
  return {
    artifactKey: options.artifactKey,
    sha256: await sha256Hex(options.bytes),
    byteSize: options.bytes.byteLength,
    mediaType: options.mediaType ?? JSON_MEDIA_TYPE,
    role: options.role,
    ...(options.unitKey === undefined ? {} : { unitKey: options.unitKey }),
    body: { kind: "bytes", bytes: options.bytes },
  };
}

/**
 * A revoked or expired session that re-authentication did not restore needs a
 * person: the passkey must be re-registered, the account unblocked or the
 * provider's terms agreed. Logins are only retried on a cooldown (hourly while
 * an agreement is pending), so this is reported rather than worked around
 * (12 §3, G3-10, G3-11).
 */
export function waitingForHuman(health: HealthState): boolean {
  if (health.lastReauthErrorCode !== null) return true;
  // The vault gave no signature: the login is tried again on its own.
  if (health.lastSignatureFailure !== null) return false;
  // Authentication was refused and re-authentication is still in its cooldown,
  // so nothing will try again on its own.
  return (
    (health.lastHttpStatus === 401 || health.lastHttpStatus === 403) &&
    health.lastReauthSuccessAt === null
  );
}

/** The safe code for a run that never started because the session was unusable. */
export function blockedErrorCode(health: HealthState): string {
  if (health.lastReauthErrorCode === "manual_agreement_required")
    return "manual_agreement_required";
  if (waitingForHuman(health)) return HUMAN_REQUIRED_CODE;
  return health.lastSignatureFailure?.code ?? SESSION_UNHEALTHY_CODE;
}

/** A `partial` run stays partial and a `failed` run never claims coverage. */
export function sharedOutcome(manifest: CollectionManifest): {
  providerOutcome: ProviderOutcome;
  coverageStatus: CoverageStatus;
  safeErrorCode?: string;
} {
  if (manifest.status === "success") {
    // The collector walks every historical page to exhaustion and verifies the
    // provider's own pagination totals, so everything this run set out to read
    // is complete. A document outside its `range` has no unit (ADR 0158).
    return { providerOutcome: "success", coverageStatus: "complete" };
  }
  return {
    providerOutcome: manifest.status === "partial" ? "partial" : "failed",
    coverageStatus: manifest.status === "partial" ? "partial" : "unknown",
    safeErrorCode: safeFailureCode(manifest.failures[0]),
  };
}

function safeFailureCode(failure: CollectionFailure | undefined): string {
  return failure?.errorCode ?? "collector_run_incomplete";
}

function collectionUnits(manifest: CollectionManifest): CollectionUnit[] {
  return (
    manifest.units ?? [
      {
        unitKey: UNIT_KEY,
        status: manifest.status,
        ...(manifest.status === "success"
          ? {}
          : { errorCode: safeFailureCode(manifest.failures[0]) }),
      },
    ]
  );
}

function artifactUnit(
  dataset: string,
  manifest: CollectionManifest,
  document?: ProviderDocument,
): string {
  if (document !== undefined) return `${document.kind}-${document.basisDate}`;
  const leverage = /^(executions-leverage-(?:open|close)-(?:recent|historical))-page-0001$/u.exec(
    dataset,
  );
  if (leverage) {
    if (!collectionUnits(manifest).some((unit) => unit.unitKey === leverage[1]))
      throw new Error("shared_leverage_unit_missing");
    return leverage[1]!;
  }
  if (dataset === "report-annual-list-page-0001") return "report-annual-index";
  const index = /^report-(?:month|pnl)-list-(\d{4})(?:-page-\d{4})?$/u.exec(dataset);
  if (index) return `report-index-${index[1]}`;
  if (/^pnl-check-\d{8}$/u.test(dataset)) return dataset;
  return dataset.startsWith("cashflows-all-") &&
    collectionUnits(manifest).some((unit) => unit.unitKey === FULL_CASHFLOW_UNIT_KEY)
    ? FULL_CASHFLOW_UNIT_KEY
    : UNIT_KEY;
}

/**
 * Defence in depth for 12 §1: `collectSbiVcTrade` strips `meta.secureKey`
 * before a body exists, and the importer refuses a staged envelope that still
 * carries it (`artifact_secure_key_present`). The shared path refuses to plan
 * one for the same reason, so a regression upstream cannot reach DATA.
 */
function assertNoSessionKey(body: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("shared_artifact_json_invalid");
  }
  const meta =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).meta
      : undefined;
  if (typeof meta === "object" && meta !== null && Object.hasOwn(meta, "secureKey")) {
    throw new Error("shared_secure_key_present");
  }
}

function runFields(input: SharedRunInput, transformations: TerminalTransformation[]) {
  const outcome = sharedOutcome(input.manifest);
  const units = collectionUnits(input.manifest);
  const fields: TerminalRunFields = {
    source: SHARED_SOURCE,
    producer: PRODUCER,
    producerVersion: input.manifest.schemaVersion,
    runId: input.manifest.runId,
    attemptId: input.identity.attemptId,
    ...(input.identity.operationId === undefined
      ? {}
      : { operationId: input.identity.operationId }),
    ...(input.identity.acquisitionSessionRef === undefined
      ? {}
      : { acquisitionSessionRef: input.identity.acquisitionSessionRef }),
    requestedScope: {
      // A run that skipped older documents did not ask for a whole snapshot.
      scopeKind: input.manifest.range === "recent" ? "unspecified" : "full_snapshot",
      startValue: null,
      endValue: null,
      unitKeys: units.map((unit) => unit.unitKey),
    },
    startedAt: input.manifest.startedAt,
    completedAt: input.manifest.completedAt,
    providerOutcome: outcome.providerOutcome,
    coverageStatus: outcome.coverageStatus,
    persistenceComplete: true,
    ...(outcome.safeErrorCode === undefined ? {} : { safeErrorCode: outcome.safeErrorCode }),
    units: units.map((unit) => ({
      unitKey: unit.unitKey,
      unitKind: UNIT_KIND,
      artifactCount: input.manifest.artifacts.filter(
        (entry) => artifactUnit(entry.dataset, input.manifest, entry.document) === unit.unitKey,
      ).length,
      coverageStatus:
        unit.status === "success" ? "complete" : unit.status === "partial" ? "partial" : "unknown",
      ...(unit.errorCode === undefined ? {} : { safeErrorCode: unit.errorCode }),
    })),
    ranges: [],
    reports: sbiVcUsageChecks({
      captures: input.captures,
      cashFlowsComplete: units.some(
        (unit) => unit.unitKey === FULL_CASHFLOW_UNIT_KEY && unit.status === "success",
      ),
      ...(input.lendingUse === undefined ? {} : { lendingUse: input.lendingUse }),
    }),
    transformations,
  };
  return fields;
}

/**
 * The `terminal-v1` plan for one run: the manifest plus one artifact per
 * collected dataset. A `failed` run with nothing collected plans the manifest
 * alone, so the failure stays a failure instead of reading downstream like a
 * complete observation of an empty account (G1-09).
 */
export async function buildSharedRunPlan(input: SharedRunInput): Promise<PersistRunPlan> {
  const staged = new Map(
    input.captures.map((capture) => [capture.artifactKey ?? capture.dataset, capture]),
  );
  const artifacts: PersistArtifact[] = [];
  const transformations: TerminalTransformation[] = [];
  for (const entry of input.manifest.artifacts) {
    const capture = staged.get(entry.artifactKey ?? entry.dataset);
    if (capture === undefined) throw new Error("shared_capture_missing");
    const body = capture.body;
    if (typeof body === "string") assertNoSessionKey(body);
    else if (entry.document === undefined) throw new Error("shared_binary_document_missing");
    const artifactKey = entry.artifactKey ?? `${entry.dataset}.json`;
    artifacts.push(
      await artifactOf({
        artifactKey,
        bytes: typeof body === "string" ? encoder.encode(body) : body,
        role: entry.document === undefined ? COLLECTOR_DERIVED_ROLE : "provider_document",
        unitKey: artifactUnit(entry.dataset, input.manifest, entry.document),
        ...(entry.document === undefined ? {} : { mediaType: entry.document.mediaType }),
      }),
    );
    transformations.push({
      transformationId: `${artifactKey}:${entry.document === undefined ? "redacted" : "extracted"}`,
      stepKind: entry.document === undefined ? "redacted" : "extracted",
      transformerId: "sbi-vc-trade-worker",
      transformerVersion: input.manifest.schemaVersion,
      // The unredacted gateway envelope carried the session `secureKey` and is
      // never retained, so it has no artifact key.
      inputArtifactKeys: [],
      outputArtifactKey: artifactKey,
    });
  }
  artifacts.push(
    await artifactOf({
      artifactKey: MANIFEST_ARTIFACT_KEY,
      bytes: encoder.encode(input.manifestJson),
      role: COLLECTOR_MANIFEST_ROLE,
    }),
  );
  return { run: runFields(input, transformations), artifacts };
}

/**
 * Persists one run into DATA. Objects first, terminal last: an `incomplete`
 * result means no terminal exists and the run is not reported persisted
 * (G1-01). Nothing here re-authenticates or re-reads the provider.
 */
export async function persistSharedRun(
  bucket: R2BucketLike,
  input: SharedRunInput,
  options: { readonly waitingForHuman?: boolean } = {},
): Promise<SharedRunSummary> {
  const plan = await buildSharedRunPlan(input);
  const result = await persistRun(bucket, plan).catch(() => {
    // Only the writer boundary is classified; planning/session failures are not.
    throw new TerminalPersistenceError("terminal_persistence_failed");
  });
  return {
    runId: input.manifest.runId,
    target: "shared",
    outcome: result.outcome,
    terminalKey: result.terminalKey,
    terminalDigest: result.terminalDigest,
    objectCount: result.outcome === "conflict" ? 0 : result.objects.length,
    manifestObjectKey:
      result.outcome === "persisted" || result.outcome === "already_persisted"
        ? (result.objects.find((object) => object.artifactKey === MANIFEST_ARTIFACT_KEY)?.key ?? "")
        : "",
    waitingForHuman: options.waitingForHuman === true,
    ...(result.outcome === "conflict" || result.outcome === "incomplete"
      ? { reasonCode: result.reasonCode }
      : {}),
  };
}

/** `persisted` and `already_persisted` are the only completion outcomes. */
export function sharedRunPersisted(summary: SharedRunSummary): boolean {
  return summary.outcome === "persisted" || summary.outcome === "already_persisted";
}

/**
 * The manifest of a collection that never started because the session was
 * unusable. It is a real run with a real terminal: the operations API has to
 * see that the scheduled collection did not happen and why, and a blocked run
 * must not look like a successful observation of an empty account (G3-10,
 * G3-11). It carries no artifact other than its own manifest.
 */
export function blockedRunManifest(options: {
  schemaVersion: string;
  runId: string;
  startedAt: string;
  completedAt: string;
  errorCode: string;
}): CollectionManifest {
  return {
    schemaVersion: options.schemaVersion,
    source: SHARED_SOURCE,
    runId: options.runId,
    startedAt: options.startedAt,
    completedAt: options.completedAt,
    status: "failed",
    artifacts: [],
    failures: [{ operation: "load_session", errorCode: options.errorCode }],
  };
}

/**
 * The Workers `R2Bucket` binding seen through the contract's minimal surface.
 * They are the same object: `R2BucketLike` names exactly the five methods
 * `persistRun` calls.
 */
export function dataBucket(bucket: R2Bucket): R2BucketLike {
  return bucket as unknown as R2BucketLike;
}
