// Shared-R2 collection runs and their stage evidence (migration 0039).
//
// The Processor's questions are four: "have I seen this terminal before, and
// under what identity?", "what happened at each stage?", "which staged
// registrations wait for their next invocation?" and "where did the bounded
// scan get to?". Each is one statement here, so the Processor holds no SQL of
// its own (unified plan 02 §3).
//
// Every write is conditional on its own absence or on the row still being
// open, and is read back by the caller through `readCollectionRun`. The 0039
// triggers refuse the rest: no delete, no re-pointing a registered run, no
// rewriting a stage attempt.
import { all, first, run, type D1Like } from "../d1.ts";

/** The idempotency tuple of plan 03 §4. */
export interface CollectionRunIdentity {
  source: string;
  runId: string;
  terminalDigest: string;
  registrationContractVersion: string;
}

export interface CollectionRunRow {
  id: number;
  source: string;
  run_id: string;
  terminal_key: string;
  terminal_digest: string;
  registration_contract_version: string;
  provider_outcome: string | null;
  provider_failure_code: string | null;
  coverage_status: string | null;
  acquisition_session_ref: string | null;
  first_seen_at: string;
  blocked_code: string | null;
  fetch_run_id: number | null;
  acquisition_session_id: number | null;
  registered_at: string | null;
}

export interface CollectionStageRow {
  id: number;
  collection_run_id: number;
  stage: string;
  state: string;
  evidence_ref: string | null;
  failure_code: string | null;
  recorded_at: string;
}

const RUN_COLUMNS = `id, source, run_id, terminal_key, terminal_digest,
 registration_contract_version, provider_outcome, provider_failure_code, coverage_status,
 acquisition_session_ref, first_seen_at, blocked_code, fetch_run_id,
 acquisition_session_id, registered_at`;

/** The row for one exact identity, or null when this terminal is new here. */
export function readCollectionRun(
  db: D1Like,
  identity: CollectionRunIdentity,
): Promise<CollectionRunRow | null> {
  return first<CollectionRunRow>(
    db,
    `SELECT ${RUN_COLUMNS} FROM collection_runs
      WHERE source = ?1 AND run_id = ?2 AND terminal_digest = ?3
        AND registration_contract_version = ?4`,
    [
      identity.source,
      identity.runId,
      identity.terminalDigest,
      identity.registrationContractVersion,
    ],
  );
}

/**
 * Every row recorded for one run id, newest first. A second manifest under the
 * same run id shows up here as a second row with a different digest, which is
 * how a conflict is detected rather than by overwriting anything (G1-06).
 */
export function readCollectionRunsFor(
  db: D1Like,
  source: string,
  runId: string,
): Promise<CollectionRunRow[]> {
  return all<CollectionRunRow>(
    db,
    `SELECT ${RUN_COLUMNS} FROM collection_runs
      WHERE source = ?1 AND run_id = ?2 ORDER BY id DESC`,
    [source, runId],
  );
}

/**
 * The blocked row one of these `persisted` evidence references names, or null.
 * The references state which stored object a refusal judged (ADR 0024,
 * amendment of 2026-12-24), so a refusal of the same object is answered
 * without its digest, and so without its bytes. The `+` keeps SQLite on the
 * run's own stages: without table statistics it would otherwise walk every
 * blocked `persisted` stage there is.
 */
export function readRunBlockedForObject(
  db: D1Like,
  run: { source: string; runId: string; registrationContractVersion: string },
  evidenceRefs: readonly [string, string],
): Promise<CollectionRunRow | null> {
  return first<CollectionRunRow>(
    db,
    `SELECT ${RUN_COLUMNS} FROM collection_runs
      WHERE source = ?1 AND run_id = ?2 AND registration_contract_version = ?3
        AND blocked_code IS NOT NULL
        AND EXISTS (SELECT 1 FROM collection_run_stages s
                     WHERE s.collection_run_id = collection_runs.id AND s.stage = 'persisted'
                       AND +s.state = 'blocked' AND s.evidence_ref IN (?4, ?5))
      ORDER BY id LIMIT 1`,
    [run.source, run.runId, run.registrationContractVersion, ...evidenceRefs],
  );
}

export interface CollectionRunSighting extends CollectionRunIdentity {
  terminalKey: string;
  providerOutcome: string | null;
  providerFailureCode?: string | null;
  coverageStatus: string | null;
  acquisitionSessionRef: string | null;
  firstSeenAt: string;
  blockedCode: string | null;
}

/**
 * Records that this terminal was seen. Conditional on its own absence, so the
 * queue consumer and the scan can both record the same sighting and only the
 * first one writes (G1-05); returns 1 for the caller that wrote it and 0 for
 * every other. Never records a run as already registered: the 0039 insert
 * trigger refuses that.
 */
export async function insertCollectionRunIfAbsent(
  db: D1Like,
  sighting: CollectionRunSighting,
): Promise<number> {
  const result = await run(
    db,
    `INSERT INTO collection_runs (
       source, run_id, terminal_key, terminal_digest, registration_contract_version,
       provider_outcome, coverage_status, acquisition_session_ref, first_seen_at, blocked_code,
       provider_failure_code
     ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
       WHERE NOT EXISTS (
         SELECT 1 FROM collection_runs
          WHERE source = ?1 AND run_id = ?2 AND terminal_digest = ?4
            AND registration_contract_version = ?5)`,
    [
      sighting.source,
      sighting.runId,
      sighting.terminalKey,
      sighting.terminalDigest,
      sighting.registrationContractVersion,
      sighting.providerOutcome,
      sighting.coverageStatus,
      sighting.acquisitionSessionRef,
      sighting.firstSeenAt,
      sighting.blockedCode,
      sighting.providerOutcome === "failed" &&
      typeof sighting.providerFailureCode === "string" &&
      sighting.providerFailureCode.length <= 100 &&
      /^[a-z0-9]/u.test(sighting.providerFailureCode) &&
      !/[^a-z0-9_-]/u.test(sighting.providerFailureCode)
        ? sighting.providerFailureCode
        : null,
    ],
  );
  return result.meta.changes;
}

/**
 * Blocks an open run. Write-once by the 0039 trigger: the first reason stays,
 * so a later sweep cannot relabel why a run stopped.
 */
export async function blockCollectionRun(
  db: D1Like,
  collectionRunId: number,
  blockedCode: string,
): Promise<number> {
  const result = await run(
    db,
    `UPDATE collection_runs SET blocked_code = ?2
      WHERE id = ?1 AND blocked_code IS NULL AND registered_at IS NULL`,
    [collectionRunId, blockedCode],
  );
  return result.meta.changes;
}

/**
 * Links the CORE rows the registration produced. Guarded on the run still
 * being unregistered, so a duplicate delivery that races this one writes
 * nothing and the caller reads back the winner's link (G1-11).
 */
export async function linkRegisteredRun(
  db: D1Like,
  collectionRunId: number,
  link: { fetchRunId: number; acquisitionSessionId: number | null; registeredAt: string },
): Promise<number> {
  const result = await run(
    db,
    `UPDATE collection_runs
        SET fetch_run_id = ?2, acquisition_session_id = ?3, registered_at = ?4
      WHERE id = ?1 AND fetch_run_id IS NULL AND registered_at IS NULL`,
    [collectionRunId, link.fetchRunId, link.acquisitionSessionId, link.registeredAt],
  );
  return result.meta.changes;
}

export interface CollectionStageInput {
  collectionRunId: number;
  stage: string;
  state: string;
  evidenceRef?: string | null;
  failureCode?: string | null;
  recordedAt: string;
}

/** Appends one stage attempt. Rows are never updated (0039 triggers). */
export async function appendCollectionStage(
  db: D1Like,
  input: CollectionStageInput,
): Promise<void> {
  await run(
    db,
    `INSERT INTO collection_run_stages
       (collection_run_id, stage, state, evidence_ref, failure_code, recorded_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    [
      input.collectionRunId,
      input.stage,
      input.state,
      input.evidenceRef ?? null,
      input.failureCode ?? null,
      input.recordedAt,
    ],
  );
}

/** The newest attempt of one stage of one run, or null when it has none. */
export function readLatestCollectionStage(
  db: D1Like,
  collectionRunId: number,
  stage: string,
): Promise<CollectionStageRow | null> {
  return first<CollectionStageRow>(
    db,
    `SELECT id, collection_run_id, stage, state, evidence_ref, failure_code, recorded_at
       FROM collection_run_stages
      WHERE collection_run_id = ?1 AND stage = ?2
      ORDER BY id DESC LIMIT 1`,
    [collectionRunId, stage],
  );
}

/** True when this run already has a completed `registered` stage. */
export async function collectionRunRegistered(
  db: D1Like,
  collectionRunId: number,
): Promise<boolean> {
  const row = await first<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM collection_run_stages
      WHERE collection_run_id = ?1 AND stage = 'registered' AND state = 'completed'`,
    [collectionRunId],
  );
  return (row?.n ?? 0) > 0;
}

// ── staged registrations waiting for their next invocation (issue #87) ─

/**
 * An open run whose newest `registered` attempt is `pending`: a registration
 * that stopped at its operation budget with its progress in CORE. `?1` is the
 * current registration contract, so a revision the Processor no longer
 * registers is never picked up again.
 */
const PENDING_REGISTRATION = `r.blocked_code IS NULL AND r.registered_at IS NULL
    AND r.registration_contract_version = ?1
    AND (SELECT s.state FROM collection_run_stages s
          WHERE s.collection_run_id = r.id AND s.stage = 'registered'
          ORDER BY s.id DESC LIMIT 1) = 'pending'`;

/** The oldest staged registrations, to be continued before new terminals are listed. */
export function readPendingRegistrations(
  db: D1Like,
  registrationContractVersion: string,
  limit: number,
): Promise<{ source: string; run_id: string }[]> {
  return all<{ source: string; run_id: string }>(
    db,
    `SELECT r.source, r.run_id FROM collection_runs r
      WHERE ${PENDING_REGISTRATION}
      ORDER BY r.id LIMIT ?2`,
    [registrationContractVersion, limit],
  );
}

export interface RegistrationBacklog {
  /**
   * Runs of this contract version seen and neither registered nor blocked,
   * for any reason. A row of an earlier version is not counted: after a
   * version bump it is never worked again, and the terminal is counted under
   * the new version once the scan sees it (ADR 0022).
   */
  unregistered: number;
  /** Of those, the staged registrations waiting for their next invocation. */
  pending: number;
  /** When the oldest pending run was first seen, or null when none is pending. */
  oldest_pending_first_seen_at: string | null;
  /** Latest `registered` stage is a retryable refusal, not a staged continuation. */
  retryable: number;
  /** Stored registration attempts across retryable runs. */
  retryable_attempts: number;
  oldest_retryable_first_seen_at: string | null;
  latest_retryable_at: string | null;
  /** Bounded, closed-code breakdown of the retryable rows. */
  retryable_codes: { code: string; count: number; attempts: number; latest_at: string | null }[];
  retryable_codes_truncated: boolean;
}

/** Counts only: how many terminals are still short of registration. */
export async function readRegistrationBacklog(
  db: D1Like,
  registrationContractVersion: string,
): Promise<RegistrationBacklog> {
  const row = await first<
    Omit<RegistrationBacklog, "retryable_codes" | "retryable_codes_truncated">
  >(
    db,
    `WITH open_runs AS (
       SELECT r.id, r.first_seen_at, s.state, s.recorded_at
         FROM collection_runs r
         LEFT JOIN collection_run_stages s ON s.id=(
           SELECT x.id FROM collection_run_stages x
            WHERE x.collection_run_id=r.id AND x.stage='registered'
            ORDER BY x.id DESC LIMIT 1)
        WHERE r.blocked_code IS NULL AND r.registered_at IS NULL
          AND r.registration_contract_version=?1)
     SELECT count(*) AS unregistered,
       coalesce(sum(state='pending'),0) AS pending,
       min(CASE WHEN state='pending' THEN first_seen_at END) AS oldest_pending_first_seen_at,
       coalesce(sum(state='retryable'),0) AS retryable,
       coalesce(sum(CASE WHEN state='retryable' THEN
         (SELECT count(*) FROM collection_run_stages a
           WHERE a.collection_run_id=open_runs.id AND a.stage='registered') ELSE 0 END),0)
         AS retryable_attempts,
       min(CASE WHEN state='retryable' THEN first_seen_at END) AS oldest_retryable_first_seen_at,
       max(CASE WHEN state='retryable' THEN recorded_at END) AS latest_retryable_at
      FROM open_runs`,
    [registrationContractVersion],
  );
  const codes = await all<{
    code: string;
    count: number;
    attempts: number;
    latest_at: string | null;
  }>(
    db,
    `SELECT CASE WHEN length(s.failure_code) BETWEEN 1 AND 64
       AND s.failure_code NOT GLOB '*[^a-z0-9_]*'
       THEN s.failure_code ELSE 'unclassified' END AS code,
       count(*) AS count,
       sum((SELECT count(*) FROM collection_run_stages a
         WHERE a.collection_run_id=r.id AND a.stage='registered')) AS attempts,
       max(s.recorded_at) AS latest_at
     FROM collection_runs r
     JOIN collection_run_stages s ON s.id=(
       SELECT x.id FROM collection_run_stages x
        WHERE x.collection_run_id=r.id AND x.stage='registered'
        ORDER BY x.id DESC LIMIT 1)
     WHERE r.blocked_code IS NULL AND r.registered_at IS NULL
       AND r.registration_contract_version=?1 AND s.state='retryable'
     GROUP BY code ORDER BY count DESC, code LIMIT 33`,
    [registrationContractVersion],
  );
  return {
    ...(row ?? {
      unregistered: 0,
      pending: 0,
      oldest_pending_first_seen_at: null,
      retryable: 0,
      retryable_attempts: 0,
      oldest_retryable_first_seen_at: null,
      latest_retryable_at: null,
    }),
    retryable_codes: codes.slice(0, 32),
    retryable_codes_truncated: codes.length > 32,
  };
}

// ── the bounded scan's cursor ───────────────────────────────────────────

export interface CollectionScanStateRow {
  lane: string;
  cursor: string | null;
  last_scan_at_ms: number;
  pages_completed: number;
  cycles_completed: number;
  last_seen: number;
  last_registered: number;
  last_blocked: number;
}

export const COLLECTION_SCAN_LANE = "collection_scan";

export async function readCollectionScanState(db: D1Like): Promise<CollectionScanStateRow | null> {
  return await first<CollectionScanStateRow>(
    db,
    `SELECT lane, cursor, last_scan_at_ms, pages_completed, cycles_completed,
            last_seen, last_registered, last_blocked
       FROM collection_scan_state WHERE lane = ?1`,
    [COLLECTION_SCAN_LANE],
  );
}

export interface CollectionScanProgress {
  /** The R2 cursor for the next tick; null finishes the cycle and restarts it. */
  cursor: string | null;
  /**
   * True when the tick dealt with its whole page. A tick held by its budget
   * lists the same page again next time: it counts neither a page nor a
   * cycle, even when that page is the first one and the cursor stays null
   * (ADR 0024).
   */
  pageFinished: boolean;
  nowMs: number;
  seen: number;
  registered: number;
  blocked: number;
}

/**
 * Records one tick of the scan. A finished page moves the cursor and counts a
 * page; a finished walk (`cursor` null after a finished page) also counts a
 * cycle and starts the next tick at the beginning of the prefix again, which
 * is what makes a terminal confirmed late reachable at all (G1-12). A held
 * tick only records when it ran and what it saw.
 */
export async function advanceCollectionScan(
  db: D1Like,
  progress: CollectionScanProgress,
): Promise<void> {
  await run(
    db,
    `UPDATE collection_scan_state
        SET cursor = ?2, last_scan_at_ms = ?3,
            pages_completed = pages_completed + ?7,
            cycles_completed = cycles_completed + CASE WHEN ?7 = 1 AND ?2 IS NULL THEN 1 ELSE 0 END,
            last_seen = ?4, last_registered = ?5, last_blocked = ?6
      WHERE lane = ?1`,
    [
      COLLECTION_SCAN_LANE,
      progress.cursor,
      progress.nowMs,
      progress.seen,
      progress.registered,
      progress.blocked,
      progress.pageFinished ? 1 : 0,
    ],
  );
}
