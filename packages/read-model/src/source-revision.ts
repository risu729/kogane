// The CORE change detector and the identity of a fixed projection input
// (unified plan 05 §2–§4, migration 0038).
//
// Why this exists. The read model used to decide "is my snapshot still the
// current context?" from `max(parse_run_id)` and a few row counts. Neither is
// the identity of the adopted set: moving one artifact's adopted parse from
// 100 to 150 leaves `max` alone while some unrelated run 900 exists, and two
// opposite changes leave a count alone. Migration 0038 instead bumps
// `core_source_revision` inside the same transaction as every write the
// projection depends on, so a change cannot be missed whoever wrote it.
//
// The revision detects and orders change. It is deliberately NOT the snapshot
// identity: a write that does not change what the projection reads still moves
// it, and a snapshot must stay the same snapshot when its content is the same.
// The identity is the digest of the captured input (05 §4).

import { sha256Hex } from "../../domain/src/context.ts";

/**
 * The dependency ledger: tables whose every write bumps `source_revision`.
 *
 * This list is the source of truth for the trigger set of migrations 0038 and
 * 0041, and `packages/read-model/test/source-revision.test.ts` asserts that the
 * triggers in a migrated database are exactly the ones this ledger declares —
 * so a new dependency table cannot be added to the schema, or to this list,
 * alone.
 */
export const SOURCE_REVISION_LEDGER = [
  // What is adopted, and what the adoption replaced.
  "parse_runs",
  "published_parse_runs",
  "publication_events",
  // The candidate facts and their exact quantities.
  "balance_observations",
  "observation_decimal_values",
  // What a dataset claims to cover, and the policy that reads the claim.
  "parse_coverage_claims",
  "dataset_snapshot_policies",
  // Accepted judgements: which scopes overlap, and why.
  "entity_relations",
  "decision_revisions",
  "card_settlement_decisions",
  // Identity: which provider account a measurement belongs to.
  "account_mappings",
  "instrument_mappings",
  "identity_observations",
  "identity_instrument_uses",
  "identity_runs",
  "identity_run_seals",
  "accounts",
  "instruments",
  "source_accounts",
  "instrument_identifiers",
  // Calculation policy, and the seal that makes evidence visible at all.
  "calculation_policies",
  "fetch_run_seals",
  // Rewards (migration 0041, U16): the versioned reference claims and the
  // provider claims a reward capture reads. A new rule version or a promoted
  // claim changes what the reward projection computes, so the fixed-input
  // capture of 05 §3 has to be able to see it.
  "reward_programs",
  "expiry_rules",
  "conversion_offers",
  "reward_bucket_claims",
  "reward_bucket_claims_v2",
  "membership_state_claims",
] as const;

/**
 * Tables that move `visibility_revision` as well as `source_revision`. A
 * restriction does not only hide rows: a subtotal computed before it is wrong,
 * so the affected snapshots are rebuilt rather than filtered (05 §7).
 */
export const VISIBILITY_REVISION_LEDGER = [
  "evidence_use_restrictions",
  "fetch_run_annotations",
] as const;

// Neither list names the economic event tables (0032), the card purchase
// sidecars (0047) or the consumption guard's tables (0070: economic_claims,
// economic_revision_seals, economic_commit_log, economic_event_times,
// economic_leg_effects, economic_identity_epochs). The balance projection does
// not read them. Every event revision, claim, seal and commit row hangs from a
// decision_revisions row, which is in the ledger, so adopting anything moves
// the revision. A batch can write a seal and commit row without a new
// decision (a replay of a pre-guard rule decision, ADR 0054); that records
// when an adoption became known, not what was adopted, and moves nothing a
// projection reads. They are not operational state either, so they do not
// belong in the exclusion list below, whose entries are checkpoint, job and
// projection-output tables. The same holds for `account_mapping_roles`
// (migration 0117): no projection reads it; the ownership-declaration check
// reads it per request, so a role recorded later than its revision changes
// nothing a projection computed.

/**
 * Deliberately outside the ledger (05 §2). Bumping the revision when the
 * projection records its own progress would make every build stale the moment
 * it wrote a row, and rebuild for ever. `fetch_runs` / `fetch_artifacts` are
 * excluded for a different reason: evidence reaches a reader only once its run
 * is sealed and its parse published, and both of those are in the ledger.
 */
export const REVISION_EXCLUDED_TABLES = [
  "projection_input_records",
  "decision_outbox",
  "operation_receipts",
  "change_plans",
  "approvals",
  "observation_parse_jobs",
  "observation_work_items",
  "observation_scan_state",
  "observation_lane_state",
  "observation_replay_plans",
  "calculation_runs",
  "report_events",
  "report_artifacts",
  "fetch_runs",
  "fetch_artifacts",
  // Operations API request records (migration 0040): an operator's request and
  // its stage log say what was asked, never what the projection reads.
  "ops_requests",
  "ops_request_stages",
  "card_settlement_scan_cursor",
  // Where the acceptance rule card-settlement-auto-v1 has read up to
  // (migration 0129); its decisions move the revision through their own rows.
  "card_settlement_auto_cursor",
  // Where the transfer rule own-transfer-auto-v1 has read up to (migration
  // 0168); its decisions move the revision through their own rows.
  "own_transfer_auto_cursor",
  // Where the trade rule securities-trade-auto-v1 has read up to (migration
  // 0184); its decisions move the revision through their own rows.
  "securities_trade_cursor",
  // Card purchase recognition scan progress (migration 0047); the recognitions
  // themselves move the revision through their decision_revisions rows.
  "card_purchase_scan_cursor",
  // Reconciliation sweep scan progress (migration 0048); the proposals it
  // writes are what readers see, the cursor is only where the sweep is.
  "reconciliation_scan_cursor",
  // The Processor's per-lane tick records (migration 0049): that a lane ran is
  // not something any projection reads.
  "processor_lane_ticks",
  // Price promotion scan progress (migration 0053): where the lane is, not
  // what a reader sees. The prices and their claims stay outside the ledger
  // like `price_observations` itself: valuation reads CORE per request.
  "price_promotion_cursor",
  // The common audit record and its daily overflow counters (migration 0075,
  // ADR 0064): who did what, through which path. An audit write never changes
  // what a projection reads, and if it moved the revision every agent read
  // (which writes one) would invalidate the read models.
  "audit_records",
  "audit_overflow_counters",
  // ADR 0129's guards (migration 0107): the Processor's rows read per hour and
  // the report job's skip gate. Both record what the Processor did; the gate
  // is keyed on this very revision, so a bump from it would never let it hold.
  "processor_read_budget_hours",
  "report_job_gates",
  // ADR 0129's snapshot memo (migration 0108): the snapshot-input counter, the
  // container registry and the stored current snapshot sets. All are derived
  // from tables the ledger covers, and the memo is keyed on the counter, so a
  // bump from a memo write would make every memo stale as it was written.
  "core_snapshot_input_revision",
  "snapshot_selection_containers",
  "snapshot_selection_keys",
  "snapshot_selection_members",
  // CORE 0132 materializes the coverage lookup from the already tracked
  // claims, published parses, seals and exclusions. It has no own evidence.
  "balance_coverage_scopes",
  // CORE 0147 summarizes sealed identifier uses. Their seals already
  // advance the revision and the derived rows have no independent input.
  "sealed_instrument_uses",
  // ADR 0129's sweep gates (migration 0109): where a cursor sweep's last
  // complete pass started. Keyed on this very revision, like the report gate.
  "processor_sweep_passes",
  // ADR 0133's review lane gate (migration 0114): the MoneyForward run it last
  // evaluated. The reviews it writes are not on the ledger either.
  "account_connection_review_state",
  // CORE 0160 lists the Vpass card-months that ever had a published statement
  // page, from the already tracked publications. It only says where a read
  // starts; the read decides currentness from tables the ledger covers.
  "vpass_statement_slots",
  // CORE 0161 lists the balance slots and the position parsers that ever had an
  // observation, for the same purpose and under the same rule.
  "balance_history_slots",
  "position_parsers",
  // The newest answer of each usage check (CORE 0164, ADR 0152): whether data
  // Kogane does not collect is in use, which no projection reads.
  "usage_check_state",
] as const;

export type LedgerTable =
  | (typeof SOURCE_REVISION_LEDGER)[number]
  | (typeof VISIBILITY_REVISION_LEDGER)[number];

const TRIGGER_EVENTS = ["insert", "update", "delete"] as const;

/** Every bump trigger the ledger declares (migrations 0038 and 0041), sorted. */
export function revisionTriggerNames(): string[] {
  return [...SOURCE_REVISION_LEDGER, ...VISIBILITY_REVISION_LEDGER]
    .flatMap((table) => TRIGGER_EVENTS.map((event) => `${table}_bump_revision_${event}`))
    .sort();
}

/**
 * The snapshot-input ledger (migration 0108, ADR 0129): the tables that decide
 * which capture of a container is current. Every write of one moves
 * `core_snapshot_input_revision.revision`, which keys the Processor's stored
 * snapshot sets (snapshot-memo.ts). Each is also in a CORE ledger above, so
 * the snapshot revision never moves without the CORE revision.
 *
 * The acquisition tables (`fetch_runs`, `fetch_artifacts`, `fetch_units` and
 * their reports, `acquisition_sessions`) are not here: a run's rows are
 * written before its seal and migration 0001 refuses any change after it, and
 * the selections read only sealed runs, so the seal's own bump covers them.
 */
export const SNAPSHOT_INPUT_REVISION_LEDGER = [
  "parse_runs",
  "published_parse_runs",
  "publication_events",
  "parse_coverage_claims",
  "dataset_snapshot_policies",
  "fetch_run_seals",
  "fetch_run_annotations",
] as const satisfies readonly LedgerTable[];

/** Every snapshot-input bump trigger migration 0108 declares, sorted. */
export function snapshotInputTriggerNames(): string[] {
  return SNAPSHOT_INPUT_REVISION_LEDGER.flatMap((table) =>
    TRIGGER_EVENTS.map((event) => `${table}_bump_snapshot_input_${event}`),
  ).sort();
}

export interface CoreRevisionRow {
  source_revision: number;
  visibility_revision: number;
  core_epoch: string;
}

/** The one read that answers "did anything I depend on change?". */
export const CORE_REVISION_SQL =
  "SELECT source_revision, visibility_revision, core_epoch FROM core_source_revision WHERE id=1";

/** The shape of the stored input; a change of shape is a change of identity. */
export const PROJECTION_INPUT_CONTRACT_VERSION = "projection-input-v1";

/**
 * `snapshotId = sha256(inputContentDigest ‖ projectionBuildDigest ‖ contractVersion)`
 * (05 §4). The content digest says what was read, the build digest says what
 * the code would do with it, and the contract version says how both were
 * encoded. Two builds agree on the id exactly when all three agree.
 */
export async function snapshotIdentity(
  inputContentDigest: string,
  projectionBuildDigest: string,
  contractVersion: string = PROJECTION_INPUT_CONTRACT_VERSION,
): Promise<string> {
  if (!/^[0-9a-f]{64}$/u.test(inputContentDigest) || !/^[0-9a-f]{64}$/u.test(projectionBuildDigest))
    throw new Error("read-model: snapshot identity needs two sha256 digests");
  return await sha256Hex(`${inputContentDigest}${projectionBuildDigest}${contractVersion}`);
}
