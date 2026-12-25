// Generator for the schema ledgers of both databases (unified plan U01 /
// chapters 04 and 06):
//
//   CORE — `infra/schema/core-ledger.{json,md}` from
//          `packages/storage-d1/migrations/core`;
//   READ — `infra/schema/read-ledger.{json,md}` from
//          `packages/storage-d1/migrations/read` (U11).
//
// A ledger is produced by applying every migration of its directory to an
// in-memory `bun:sqlite` database and reading `sqlite_master` and the PRAGMAs
// back out, so it describes the schema the migrations actually build rather
// than what anyone believes they build. The two directories are never mixed:
// each profile names its own, which is the same separation the wrangler
// configurations keep (06 §2).
//
// Chapter 04 §2 divides the tables into what stays in CORE, what may move to
// READ and what is operational state, and states the rule this file exists to
// keep: **a table nobody classified is kept**. `scripts/core-schema-ledger.test.ts`
// fails when a table has no classification, so a new migration cannot add a
// table that silently falls outside the retention decision (acceptance test
// G0-01), and it fails when the committed ledger differs from a fresh dump.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MIGRATIONS_DIR = "packages/storage-d1/migrations/core";
export const LEDGER_JSON_PATH = "infra/schema/core-ledger.json";
export const LEDGER_MARKDOWN_PATH = "infra/schema/core-ledger.md";
export const READ_MIGRATIONS_DIR = "packages/storage-d1/migrations/read";
export const READ_LEDGER_JSON_PATH = "infra/schema/read-ledger.json";
export const READ_LEDGER_MARKDOWN_PATH = "infra/schema/read-ledger.md";

export type Classification =
  | "core-keep"
  | "read-candidate"
  | "operational-mutable"
  | "unclassified-keep"
  // READ-side (U11): what the projection is, and the state that drives a build.
  | "read-projection"
  | "read-operational";

interface ClassificationEntry {
  classification: Classification;
  /** The row of chapter 04 §2 this table was read from, or why it has none. */
  planRow: string;
}

/**
 * Chapter 04 §2, transcribed table by table.
 *
 * The chapter itself says it lists the groups whose names could be confirmed
 * and not the full schema, and that the default for anything unlisted is to
 * keep it. `unclassified-keep` is therefore a real answer, not a gap: those
 * tables are kept and are out of scope for any cleanup until someone classifies
 * them on purpose.
 */
export const CLASSIFICATION: Readonly<Record<string, ClassificationEntry>> = {
  // CORE 0123: every non-rule pending-to-posted decision keyed by the two
  // provider rows it is about, written by triggers beside the decision.
  pending_posted_reviewed_rows: {
    classification: "core-keep",
    planRow: "decisions and relations",
  },
  sbi_mailbox_progress: {
    classification: "operational-mutable",
    planRow: "SBI mailbox bounded-run continuation cursor; no evidence or session material",
  },
  instrument_temporal_acceptances: {
    classification: "core-keep",
    planRow: "append-only temporal identity acceptance journal (ADR 0055)",
  },
  instrument_temporal_versions: {
    classification: "core-keep",
    planRow: "sealed append-only temporal identity version members (ADR 0055)",
  },
  collection_schedules: {
    classification: "operational-mutable",
    planRow: "alarm configuration and reservations",
  },
  collection_schedule_revisions: {
    classification: "core-keep",
    planRow: "append-only schedule configuration audit",
  },
  collection_schedule_occurrences: {
    classification: "operational-mutable",
    planRow: "claimed scheduling receipts; no financial evidence",
  },
  provider_maintenance_references: {
    classification: "operational-mutable",
    planRow: "current public maintenance provenance",
  },
  provider_maintenance_rules: {
    classification: "core-keep",
    planRow: "append-only public maintenance revisions",
  },
  collection_execution_leases: {
    classification: "operational-mutable",
    planRow: "provider execution exclusion",
  },
  // Provider logins and the login notices they explain (0127, ADR 0140):
  // claim bookkeeping for the Fumi owner, never evidence.
  provider_logins: {
    classification: "operational-mutable",
    planRow: "provider login records for notice correlation",
  },
  login_notice_offers: {
    classification: "operational-mutable",
    planRow: "login notice owner receipts",
  },
  // The official-site maintenance re-survey (0069, ADR 0050): what was
  // fetched, what it would change and the operator's decision are append-only
  // evidence; the per-page cursor is the lane's bookkeeping.
  maintenance_survey_fetches: {
    classification: "core-keep",
    planRow: "append-only maintenance survey fetch provenance",
  },
  maintenance_survey_proposals: {
    classification: "core-keep",
    planRow: "append-only maintenance survey proposals",
  },
  maintenance_survey_decisions: {
    classification: "core-keep",
    planRow: "append-only operator decisions on maintenance survey proposals",
  },
  maintenance_survey_cursors: {
    classification: "operational-mutable",
    planRow: "maintenance survey lane position and freshness",
  },
  // acquisition_sessions, fetch_runs/units/reports/ranges/page groups → CORE
  acquisition_sessions: { classification: "core-keep", planRow: "acquisition and fetch history" },
  artifact_ranges: { classification: "core-keep", planRow: "acquisition and fetch history" },
  fetch_page_groups: { classification: "core-keep", planRow: "acquisition and fetch history" },
  fetch_run_ranges: { classification: "core-keep", planRow: "acquisition and fetch history" },
  fetch_run_reports: { classification: "core-keep", planRow: "acquisition and fetch history" },
  fetch_runs: { classification: "core-keep", planRow: "acquisition and fetch history" },
  fetch_unit_reports: { classification: "core-keep", planRow: "acquisition and fetch history" },
  fetch_units: { classification: "core-keep", planRow: "acquisition and fetch history" },
  // raw_objects, fetch_artifacts, origin/transform/artifact relations → CORE + DATA R2
  artifact_email_metadata: { classification: "core-keep", planRow: "raw objects and origin" },
  artifact_file_metadata: { classification: "core-keep", planRow: "raw objects and origin" },
  artifact_http_metadata: { classification: "core-keep", planRow: "raw objects and origin" },
  artifact_relations: { classification: "core-keep", planRow: "raw objects and origin" },
  artifact_storage_metadata: { classification: "core-keep", planRow: "raw objects and origin" },
  artifact_transform_steps: { classification: "core-keep", planRow: "raw objects and origin" },
  fetch_artifacts: { classification: "core-keep", planRow: "raw objects and origin" },
  raw_objects: { classification: "core-keep", planRow: "raw objects and origin" },
  // inventories, seals, ingestion_attempts, verification events → CORE
  fetch_run_seals: { classification: "core-keep", planRow: "inventories, seals and verification" },
  ingestion_attempts: {
    classification: "core-keep",
    planRow: "inventories, seals and verification",
  },
  raw_object_verification_events: {
    classification: "core-keep",
    planRow: "inventories, seals and verification",
  },
  run_inventories: { classification: "core-keep", planRow: "inventories, seals and verification" },
  run_inventory_items: {
    classification: "core-keep",
    planRow: "inventories, seals and verification",
  },
  // parse_runs, every observation, parse_coverage_claims → CORE
  balance_observations: { classification: "core-keep", planRow: "parse runs and observations" },
  parse_coverage_claims: { classification: "core-keep", planRow: "parse runs and observations" },
  parse_runs: { classification: "core-keep", planRow: "parse runs and observations" },
  position_observations: { classification: "core-keep", planRow: "parse runs and observations" },
  transaction_observations: { classification: "core-keep", planRow: "parse runs and observations" },
  valuation_observations: { classification: "core-keep", planRow: "parse runs and observations" },
  scheduled_payment_observations: {
    classification: "core-keep",
    planRow: "parse runs and observations",
  },
  aggregator_link_status_observations: {
    classification: "core-keep",
    planRow: "parse runs and observations",
  },
  card_use_notice_observations: {
    classification: "core-keep",
    planRow: "parse runs and observations",
  },
  // metadata_projections/inputs, parse_input_references → CORE
  metadata_projection_inputs: { classification: "core-keep", planRow: "metadata projections" },
  metadata_projections: { classification: "core-keep", planRow: "metadata projections" },
  parse_input_references: { classification: "core-keep", planRow: "metadata projections" },
  // parser_releases, parse_run_candidates, comparisons, activations → CORE
  active_releases: { classification: "core-keep", planRow: "parser releases and activations" },
  parse_run_candidates: {
    classification: "core-keep",
    planRow: "parser releases and activations",
  },
  parser_releases: { classification: "core-keep", planRow: "parser releases and activations" },
  release_activation_events: {
    classification: "core-keep",
    planRow: "parser releases and activations",
  },
  release_comparisons: { classification: "core-keep", planRow: "parser releases and activations" },
  // published_parse_runs, publication_events → CORE
  publication_events: { classification: "core-keep", planRow: "publication pointer and history" },
  published_parse_runs: {
    classification: "core-keep",
    planRow: "publication pointer and history",
  },
  // observation_decimal_values → CORE initially
  observation_decimal_values: {
    classification: "core-keep",
    planRow: "observation_decimal_values (CORE for now; columns may be copied to READ)",
  },
  // source_accounts, identifiers, identity runs/seals, mapping revisions → CORE
  account_mappings: { classification: "core-keep", planRow: "identity and mappings" },
  // ADR 0012 amendment 2026-12-01 (0117): the role each rule revision's plan
  // gave its source account, append-only like the revisions.
  account_mapping_roles: { classification: "core-keep", planRow: "identity and mappings" },
  accounts: { classification: "core-keep", planRow: "identity and mappings" },
  // CORE 0147 writes one immutable witness for each distinct use at seal.
  sealed_instrument_uses: { classification: "core-keep", planRow: "identity and mappings" },
  identity_instrument_uses: { classification: "core-keep", planRow: "identity and mappings" },
  identity_observations: { classification: "core-keep", planRow: "identity and mappings" },
  identity_run_policies: { classification: "core-keep", planRow: "identity and mappings" },
  identity_run_seals: { classification: "core-keep", planRow: "identity and mappings" },
  identity_runs: { classification: "core-keep", planRow: "identity and mappings" },
  identity_vpass_bindings: { classification: "core-keep", planRow: "identity and mappings" },
  instrument_identifiers: { classification: "core-keep", planRow: "identity and mappings" },
  instrument_mappings: { classification: "core-keep", planRow: "identity and mappings" },
  instruments: { classification: "core-keep", planRow: "identity and mappings" },
  source_accounts: { classification: "core-keep", planRow: "identity and mappings" },
  source_external_ids: { classification: "core-keep", planRow: "identity and mappings" },
  // decision_operations/revisions, entity_relations, connection reviews → CORE
  account_connection_reviews: { classification: "core-keep", planRow: "decisions and relations" },
  // ADR 0133: the Processor's connection reviews (0114), append-only like 0023's.
  account_connection_reviews_v2: {
    classification: "core-keep",
    planRow: "decisions and relations",
  },
  // ADR 0133: the review lane's gate, the input it last evaluated; one row.
  account_connection_review_state: {
    classification: "operational-mutable",
    planRow: "cursor sweep pass gates",
  },
  // ADR 0139 (0126): the owner's per-card debit account settings, append-only
  // revisions decided through the change lifecycle.
  card_debit_account_settings: {
    classification: "core-keep",
    planRow: "decisions and relations",
  },
  decision_operations: { classification: "core-keep", planRow: "decisions and relations" },
  decision_revisions: { classification: "core-keep", planRow: "decisions and relations" },
  entity_relations: { classification: "core-keep", planRow: "decisions and relations" },
  // change_plans, approvals, operation_receipts, decision_outbox → CORE
  approvals: { classification: "core-keep", planRow: "change plans, approvals and receipts" },
  change_plans: { classification: "core-keep", planRow: "change plans, approvals and receipts" },
  decision_outbox: { classification: "core-keep", planRow: "change plans, approvals and receipts" },
  operation_receipts: {
    classification: "core-keep",
    planRow: "change plans, approvals and receipts",
  },
  // The operations API's own acceptance records (0040) sit in the same row:
  // an accepted request is the promise of follow-up work, and its stage rows
  // are the evidence that work happened. Both stay in CORE.
  ops_requests: { classification: "core-keep", planRow: "change plans, approvals and receipts" },
  ops_request_stages: {
    classification: "core-keep",
    planRow: "change plans, approvals and receipts",
  },
  // The collector execution of an accepted request (0068, ADR 0048): job
  // state that moves forward through closed states, like the scheduling
  // receipts. The request it executes and its stage evidence stay core-keep.
  ops_collector_dispatches: {
    classification: "operational-mutable",
    planRow: "operation collector execution state",
  },
  // The common audit record (0075, ADR 0064): one append-only envelope per
  // operation that references the logs above by id, kept without pruning like
  // the decision log. Its daily overflow counters are mutable bookkeeping
  // that the Processor turns into records and deletes once the day ends.
  audit_records: { classification: "core-keep", planRow: "common audit records (ADR 0064)" },
  audit_overflow_counters: {
    classification: "operational-mutable",
    planRow: "daily audit overflow counters (ADR 0064)",
  },
  // The shared-R2 terminal registration records (0039) sit in the same row as
  // the rest of the acquisition history: `collection_runs` is the fact that a
  // terminal was seen for one run under one registration contract, and its
  // stage rows are the evidence of what happened to it (03 §5). Both are CORE
  // and neither is derivable from a `last_success_at`.
  collection_runs: { classification: "core-keep", planRow: "acquisition and fetch history" },
  collection_run_stages: {
    classification: "core-keep",
    planRow: "acquisition and fetch history",
  },
  // The bounded terminal scan's R2 cursor: a checkpoint, resettable, and
  // excluded from anything that treats a row as evidence.
  collection_scan_state: {
    classification: "operational-mutable",
    planRow:
      "parse jobs, replay plans, work items, lane state (CORE until checkpoints are split out)",
  },
  // parse jobs, replay plans, work items, lane state → CORE for now, mutable
  observation_lane_state: {
    classification: "operational-mutable",
    planRow:
      "parse jobs, replay plans, work items, lane state (CORE until checkpoints are split out)",
  },
  observation_parse_jobs: {
    classification: "operational-mutable",
    planRow:
      "parse jobs, replay plans, work items, lane state (CORE until checkpoints are split out)",
  },
  observation_replay_plans: {
    classification: "operational-mutable",
    planRow:
      "parse jobs, replay plans, work items, lane state (CORE until checkpoints are split out)",
  },
  observation_work_items: {
    classification: "operational-mutable",
    planRow:
      "parse jobs, replay plans, work items, lane state (CORE until checkpoints are split out)",
  },
  card_settlement_candidates: {
    classification: "core-keep",
    planRow: "card settlement evidence and decisions",
  },
  card_settlement_decisions: {
    classification: "core-keep",
    planRow: "card settlement evidence and decisions",
  },
  card_settlement_allocation_withdrawals: {
    classification: "core-keep",
    planRow: "card settlement evidence and decisions",
  },
  card_settlement_scan_cursor: {
    classification: "operational-mutable",
    planRow: "bounded card settlement scan progress",
  },
  // ADR 0139 rule amendment (0129): where card-settlement-auto-v1 has read up
  // to, one row of rowid marks; its decisions move the revision on their own.
  card_settlement_auto_cursor: {
    classification: "operational-mutable",
    planRow: "bounded card settlement scan progress",
  },
  // ADR 0154 (0168): where own-transfer-auto-v1 has read up to, one row of
  // rowid marks; its adoptions move the revision on their own.
  own_transfer_auto_cursor: {
    classification: "operational-mutable",
    planRow: "bounded own-transfer scan progress",
  },
  // ADR 0157 (0185): what securities-trade-auto-v1 has judged by, one row of
  // rowid marks; its events move the revision on their own.
  securities_trade_cursor: {
    classification: "operational-mutable",
    planRow: "bounded securities trade scan progress",
  },
  // 0060 (ADR 0032): the card provider's own statement of the debit account,
  // read from stored MyJCB pages, and what it says about each settlement
  // candidate. Both append-only evidence; neither is lane state.
  card_debit_account_statement: {
    classification: "core-keep",
    planRow: "card settlement evidence and decisions",
  },
  card_settlement_debit_account_evidence: {
    classification: "core-keep",
    planRow: "card settlement evidence and decisions",
  },
  card_purchase_recognitions: {
    classification: "core-keep",
    planRow: "card purchase recognition evidence",
  },
  card_purchase_recognition_keys: {
    classification: "core-keep",
    planRow: "card purchase recognition evidence",
  },
  card_purchase_retirement_check: {
    classification: "operational-mutable",
    planRow: "latched clean proof for purchase retirement; invalidate by clearing clean_revision",
  },
  card_purchase_scan_cursor: {
    classification: "operational-mutable",
    planRow: "bounded card purchase scan progress",
  },
  // The Processor's last ticks per lane (0049): diagnosis bookkeeping pruned
  // to one day per lane, never evidence.
  processor_lane_ticks: {
    classification: "operational-mutable",
    planRow: "bounded processor lane tick records",
  },
  // reconciliation_proposals → CORE
  reconciliation_proposals: { classification: "core-keep", planRow: "reconciliation proposals" },
  reconciliation_scan_cursor: {
    classification: "operational-mutable",
    planRow: "bounded reconciliation scan progress",
  },
  // economic_event_revisions, legs, allocations, obligations, settlements → CORE
  allocations: { classification: "core-keep", planRow: "economic events" },
  economic_event_revisions: { classification: "core-keep", planRow: "economic events" },
  economic_legs: { classification: "core-keep", planRow: "economic events" },
  obligation_revisions: { classification: "core-keep", planRow: "economic events" },
  // 0070 (ADR 0054): the common consumption guard. Claims, seals, role-typed
  // times, leg effects and the commit log are append-only records of what was
  // adopted and when it became known; the identity epochs are append-only
  // declarations. None is lane state.
  economic_claims: { classification: "core-keep", planRow: "economic events" },
  economic_commit_log: { classification: "core-keep", planRow: "economic events" },
  economic_event_times: { classification: "core-keep", planRow: "economic events" },
  economic_identity_epochs: { classification: "core-keep", planRow: "economic events" },
  economic_leg_effects: { classification: "core-keep", planRow: "economic events" },
  economic_revision_seals: { classification: "core-keep", planRow: "economic events" },
  // 0072 (ADR 0057): own-transfer proposals and their retirements. Append-only
  // proposals a person reviews; nothing adopts from them. Not lane state.
  own_transfer_proposal_retirements: { classification: "core-keep", planRow: "economic events" },
  own_transfer_proposals: { classification: "core-keep", planRow: "economic events" },
  settlement_relations: { classification: "core-keep", planRow: "economic events" },
  // reward_programs, expiry_rules, conversion_offers → CORE
  conversion_offers: { classification: "core-keep", planRow: "reward reference claims" },
  expiry_rules: { classification: "core-keep", planRow: "reward reference claims" },
  reward_programs: { classification: "core-keep", planRow: "reward reference claims" },
  // reward_bucket_claims, membership_state_claims → CORE
  membership_state_claims: {
    classification: "core-keep",
    planRow: "provider/self-reported claims",
  },
  reward_bucket_claims: { classification: "core-keep", planRow: "provider/self-reported claims" },
  // price_observations, calculation_policies → CORE
  calculation_policies: { classification: "core-keep", planRow: "prices and calculation policies" },
  price_observations: { classification: "core-keep", planRow: "prices and calculation policies" },
  // Which claim each promoted price came from (0053): evidence, append-only.
  price_observation_claims: {
    classification: "core-keep",
    planRow: "prices and calculation policies",
  },
  reward_bucket_claims_v2: {
    classification: "core-keep",
    planRow: "append-only canonical reward source claims with unclassified provider semantics",
  },
  // The price promotion lane's scan progress per claim kind (0053).
  price_promotion_cursor: {
    classification: "operational-mutable",
    planRow: "bounded price promotion scan progress",
  },
  // The Processor's rows read per hour (0107, ADR 0129): the daily read
  // budget's input, pruned to 48 hours, never evidence.
  processor_read_budget_hours: {
    classification: "operational-mutable",
    planRow: "bounded processor rows-read per hour",
  },
  // The report job's skip gate (0107, ADR 0129): which stored report answers
  // an unchanged input key. Rewritten in place; the reports stay in
  // report_artifacts.
  report_job_gates: {
    classification: "operational-mutable",
    planRow: "report job skip gate",
  },
  // The snapshot memo (0108, ADR 0129): the snapshot-input counter, the
  // registry of containers with a published parse, and the Processor's stored
  // current snapshot sets. All derived from CORE evidence; the sets are
  // replaced whenever the counter moves.
  core_snapshot_input_revision: {
    classification: "operational-mutable",
    planRow: "snapshot-input revision counter",
  },
  snapshot_selection_containers: {
    classification: "operational-mutable",
    planRow: "snapshot container registry",
  },
  snapshot_selection_keys: {
    classification: "operational-mutable",
    planRow: "stored current snapshot sets",
  },
  // ADR 0129 (0160): the Vpass card-months a read starts from. Written by
  // triggers on published_parse_runs, which could rebuild it at any time.
  vpass_statement_slots: {
    classification: "operational-mutable",
    planRow: "Vpass card-month registry",
  },
  // ADR 0129 (0161): where the balance and position reads start. Written by
  // triggers on the observation tables, which could rebuild them at any time.
  balance_history_slots: {
    classification: "operational-mutable",
    planRow: "balance slot registry",
  },
  position_parsers: {
    classification: "operational-mutable",
    planRow: "position parser registry",
  },
  // ADR 0152 (0164): the newest answer of each usage check. The terminals that
  // gave it stay in R2.
  usage_check_state: {
    classification: "operational-mutable",
    planRow: "usage check answers",
  },
  balance_coverage_scopes: {
    classification: "operational-mutable",
    planRow: "published coverage lookup for current balance candidates",
  },
  snapshot_selection_members: {
    classification: "operational-mutable",
    planRow: "stored current snapshot sets",
  },
  // The cursor sweeps' gates (0109, ADR 0129): the revision each sweep's last
  // complete pass started at. Rewritten in place, one row per sweep.
  processor_sweep_passes: {
    classification: "operational-mutable",
    planRow: "cursor sweep pass gates",
  },
  // calculation_runs/results, report_artifacts/events → CORE + DATA R2
  calculation_results: { classification: "core-keep", planRow: "calculation runs and reports" },
  calculation_runs: { classification: "core-keep", planRow: "calculation runs and reports" },
  report_artifacts: { classification: "core-keep", planRow: "calculation runs and reports" },
  report_events: { classification: "core-keep", planRow: "calculation runs and reports" },
  // evidence_use_restrictions, retention, grant/revocation → CORE
  evidence_use_restrictions: {
    classification: "core-keep",
    planRow: "evidence use restrictions and retention",
  },
  retention_classes: {
    classification: "core-keep",
    planRow: "evidence use restrictions and retention",
  },
  // sources/producers, routes, applied configuration state → CORE
  http_scope_rules: { classification: "core-keep", planRow: "sources, producers and routes" },
  ingest_client_producers: {
    classification: "core-keep",
    planRow: "sources, producers and routes",
  },
  ingest_client_routes: { classification: "core-keep", planRow: "sources, producers and routes" },
  ingest_clients: { classification: "core-keep", planRow: "sources, producers and routes" },
  origin_template_policies: {
    classification: "core-keep",
    planRow: "sources, producers and routes",
  },
  producer_sources: { classification: "core-keep", planRow: "sources, producers and routes" },
  producers: { classification: "core-keep", planRow: "sources, producers and routes" },
  sources: { classification: "core-keep", planRow: "sources, producers and routes" },
  // Canonical revision and captured inputs remain in CORE.
  core_source_revision: {
    classification: "core-keep",
    planRow:
      "CORE: the change detector every dependency write bumps (05 §2); operational in shape, but it is the ordering of CORE itself and a restore has to carry it",
  },
  projection_input_records: {
    classification: "core-keep",
    planRow:
      "CORE: the fixed input a build was made from (05 §3), referenced by the job and kept with the evidence it names",
  },
  // Not named in 04 §2. Default: keep (G0-01).
  dataset_snapshot_policies: {
    classification: "unclassified-keep",
    planRow: "not named in 04 §2; coverage policy configuration added by 0025",
  },
  fetch_run_annotations: {
    classification: "unclassified-keep",
    planRow: "not named in 04 §2; run annotations that the financial views read (0003)",
  },
  observation_artifact_metadata: {
    classification: "unclassified-keep",
    planRow: "not named in 04 §2; pipeline artifact metadata (0017)",
  },
  observation_scan_state: {
    classification: "unclassified-keep",
    planRow: "not named in 04 §2; single-row scan cursor (0017), same family as the checkpoint row",
  },
  parse_issues: {
    classification: "unclassified-keep",
    planRow: "not named in 04 §2; created with parse_coverage_claims (0025)",
  },
};

/**
 * The READ database of U11. Every table here is rebuildable by definition: the
 * projection of one fixed input, the references it was built from, and the
 * operational state of the builds. Nothing in it is a record of what a provider
 * reported, and nothing in it is the record of a decision (04 §1, §3).
 */
export const READ_CLASSIFICATION: Readonly<Record<string, ClassificationEntry>> = {
  reward_provider_expiry_sections: {
    classification: "read-projection",
    planRow:
      "READ: non-additive provider expiry display sections of one fixed reward snapshot (ADR 0068)",
  },
  reward_provider_display_checkpoints: {
    classification: "read-operational",
    planRow: "READ: bounded provider display stream progress committed with its chunk (ADR 0068)",
  },
  balance_read_snapshots: {
    classification: "read-projection",
    planRow: "READ: one build of the projection, keyed by content and attempt (05 §4)",
  },
  current_balance_projection: {
    classification: "read-projection",
    planRow: "READ: the candidate measurements of one snapshot (04 §2)",
  },
  scope_relations: {
    classification: "read-projection",
    planRow: "READ: the typed scope relations of one snapshot (04 §2, §3)",
  },
  snapshot_input_refs: {
    classification: "read-projection",
    planRow: "READ: CORE references and digests copied from the fixed input (04 §3)",
  },
  balance_snapshot_pointer: {
    classification: "read-operational",
    planRow: "READ: the active snapshot, switched in the same batch as the seal (05 §5)",
  },
  read_build_checkpoints: {
    classification: "read-operational",
    planRow: "READ: where a bounded build got to, committed with its chunk (05 §4)",
  },
  read_instance: {
    classification: "read-operational",
    planRow: "READ: the identity of this physical database; a rebuild is a new one (05 §7)",
  },
  // The second stage of 04 §2: the reward tables, admitted to READ once the
  // evaluation time, the original request and the rule are fixed (U16).
  reward_expiry_snapshots: {
    classification: "read-projection",
    planRow: "READ: one reward build under one fixed evaluation input (04 §2, 05 §3)",
  },
  reward_expiry_estimates: {
    classification: "read-projection",
    planRow: "READ: the estimated deadlines of one snapshot (04 §2, second stage)",
  },
  reward_expiry_estimates_v2: {
    classification: "read-projection",
    planRow:
      "READ: corrected bucket kinds and displayed expiry of a fixed snapshot (ADR 0049 amendment)",
  },
  reward_conversion_simulations: {
    classification: "read-projection",
    planRow: "READ: saved simulations replayed under the snapshot's fixed offers (04 §2, G2-20)",
  },
  reward_snapshot_input_refs: {
    classification: "read-projection",
    planRow: "READ: rules, offers and claims copied from the fixed reward input (04 §3)",
  },
  reward_snapshot_pointer: {
    classification: "read-operational",
    planRow: "READ: the active reward snapshot, switched in the same batch as the seal (05 §5)",
  },
  reward_build_checkpoints: {
    classification: "read-operational",
    planRow: "READ: where a bounded reward build got to, committed with its chunk (05 §4)",
  },
};

/** One ledger: which migrations it describes and how its tables are classified. */
export interface LedgerProfile {
  name: string;
  migrationsDir: string;
  classification: Readonly<Record<string, ClassificationEntry>>;
  /** The classification values this ledger reports, in order. */
  classifications: readonly Classification[];
  plan: string;
  jsonPath: string;
  markdownPath: string;
  /** The paragraph under the heading of the markdown ledger. */
  rule: readonly string[];
}

export const CORE_PROFILE: LedgerProfile = {
  name: "CORE",
  migrationsDir: MIGRATIONS_DIR,
  classification: CLASSIFICATION,
  classifications: ["core-keep", "read-candidate", "operational-mutable", "unclassified-keep"],
  plan: "unified plan U01; chapters 04 §2 and 06 §1; acceptance test G0-01",
  jsonPath: LEDGER_JSON_PATH,
  markdownPath: LEDGER_MARKDOWN_PATH,
  rule: [
    "Classification follows chapter 04 §2. That chapter lists the groups whose names could be",
    "confirmed, not the whole schema, and sets the rule this ledger exists to keep: **a table nobody",
    "classified is kept** (`unclassified-keep`) and is out of scope for any cleanup — acceptance",
    "test G0-01.",
  ],
};

export const READ_PROFILE: LedgerProfile = {
  name: "READ",
  migrationsDir: READ_MIGRATIONS_DIR,
  classification: READ_CLASSIFICATION,
  classifications: ["read-projection", "read-operational"],
  plan: "unified plan U11 and U16; chapters 04 §1–§3 and 05 §3–§7; acceptance tests G0-09, G3-01, G2-19, G2-20",
  jsonPath: READ_LEDGER_JSON_PATH,
  markdownPath: READ_LEDGER_MARKDOWN_PATH,
  rule: [
    "Every table here is rebuildable: the projection of one fixed input, the CORE references it was",
    "built from, and the operational state of the builds. No foreign key names a CORE table — two D1",
    "databases cannot be joined and cannot commit together (04 §1) — and losing this database costs a",
    "rebuild and every open cursor, never a piece of evidence, a decision or a receipt (G0-09).",
  ],
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * True while a `CREATE TRIGGER … BEGIN` body has not reached its closing `END`.
 *
 * `END` also closes a `CASE` expression, so the body is open until the `END`
 * that balances `BEGIN` once every `CASE … END` in between is paired off.
 * Quoted text is dropped before counting, so a string that says BEGIN or END
 * cannot open or close anything.
 */
function insideTriggerBody(statement: string): boolean {
  if (!/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/iu.test(statement)) return false;
  const bare = statement.replaceAll(/'[^']*'|"[^"]*"|`[^`]*`|\[[^\]]*\]/gu, " ");
  const words = (bare.match(/[A-Za-z_]+/gu) ?? []).map((word) => word.toUpperCase());
  const begin = words.indexOf("BEGIN");
  if (begin === -1) return true;
  let openCases = 0;
  for (const word of words.slice(begin + 1)) {
    if (word === "CASE") openCases += 1;
    else if (word === "END") {
      if (openCases === 0) return false;
      openCases -= 1;
    }
  }
  return true;
}

/**
 * Split a migration into top-level statements.
 *
 * The only subtlety is `CREATE TRIGGER … BEGIN … END;`: the semicolons inside
 * the body do not end the statement. Comments and quoted text are skipped so a
 * `;` or `--` inside a string never splits anything.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let index = 0;
  const closers: Record<string, string> = { "'": "'", '"': '"', "`": "`", "[": "]" };
  while (index < sql.length) {
    const character = sql[index] as string;
    const closer = closers[character];
    if (closer !== undefined) {
      const start = index;
      index += 1;
      while (index < sql.length && sql[index] !== closer) index += 1;
      index += 1;
      current += sql.slice(start, Math.min(index, sql.length));
      continue;
    }
    if (character === "-" && sql[index + 1] === "-") {
      while (index < sql.length && sql[index] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && sql[index + 1] === "*") {
      const end = sql.indexOf("*/", index + 2);
      index = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (character === ";") {
      if (insideTriggerBody(current)) {
        current += character;
        index += 1;
        continue;
      }
      if (current.trim() !== "") statements.push(current.trim());
      current = "";
      index += 1;
      continue;
    }
    current += character;
    index += 1;
  }
  if (current.trim() !== "") statements.push(current.trim());
  return statements;
}

export interface MigrationRecord {
  file: string;
  statementCount: number;
  /**
   * Top-level `INSERT` and `REPLACE` statements, one behind a `WITH` included:
   * seed rows and in-migration backfill (06 §1).
   */
  insertStatements: { table: string; kind: "seed-or-backfill" }[];
  sha256: string;
}

export interface TableRecord {
  name: string;
  classification: Classification;
  planRow: string;
  strict: boolean;
  withoutRowid: boolean;
  columns: { name: string; type: string; notNull: boolean; default: string | null; pk: number }[];
  primaryKey: string[];
  foreignKeys: { column: string; references: string; onDelete: string; onUpdate: string }[];
  indexes: { name: string; unique: boolean; partial: boolean; columns: string[] }[];
  triggers: string[];
  noUpdateTriggers: string[];
  noDeleteTriggers: string[];
  appendOnly: boolean;
  sqlSha256: string;
}

export interface SchemaLedger {
  generatedBy: string;
  plan: string;
  migrationsDir: string;
  migrations: MigrationRecord[];
  tables: TableRecord[];
  views: { name: string; columns: string[]; sqlSha256: string }[];
  triggers: { name: string; table: string; timing: string; event: string; sqlSha256: string }[];
  indexes: { name: string; table: string; sqlSha256: string }[];
  summary: {
    tableCount: number;
    viewCount: number;
    triggerCount: number;
    explicitIndexCount: number;
    byClassification: Record<Classification, string[]>;
    tablesWithoutAppendOnlyGuards: string[];
    nonStrictTables: string[];
    withoutRowidTables: string[];
    migrationsWithInserts: string[];
    schemaSha256: string;
  };
}

interface MasterRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

/** Quote characters of SQL text and identifiers, and what closes each. */
const QUOTE_CLOSERS: Readonly<Record<string, string>> = { "'": "'", '"': '"', "`": "`", "[": "]" };

/**
 * The table a statement writes new rows into, or undefined when it writes none.
 *
 * A row-writing statement need not begin with `INSERT`: `REPLACE INTO` is one,
 * and so is an `INSERT` behind common table expressions (`WITH [RECURSIVE] …
 * INSERT …`). Only the statement's own top level counts, so the text inside
 * parentheses and quotes (a CTE body, a subquery, a string literal, a quoted
 * name that reads like a keyword) is set aside first; a trigger's body is the
 * `CREATE TRIGGER` statement's, not an insert of its own. A writing statement
 * whose table cannot be read, a quoted one included, is `(unknown)`, never
 * left out. The statement comes from `splitSqlStatements`, which has already
 * dropped its comments.
 */
export function insertTarget(statement: string): string | undefined {
  let top = "";
  let depth = 0;
  for (let index = 0; index < statement.length; index += 1) {
    const character = statement[index] as string;
    const closer = QUOTE_CLOSERS[character];
    if (closer !== undefined) {
      const end = statement.indexOf(closer, index + 1);
      if (depth === 0) top += character + closer;
      index = end === -1 ? statement.length : end;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) top += character;
  }
  const writes =
    /^(?:WITH\b(?:(?!\b(?:INSERT|REPLACE|UPDATE|DELETE|SELECT)\b)[^])*)?\b(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\b/iu.exec(
      top.trimStart(),
    );
  if (writes === null) return undefined;
  const target = /^\s*(?<table>[A-Za-z_][A-Za-z0-9_]*)/u.exec(
    top.trimStart().slice(writes[0].length),
  );
  return target?.groups?.["table"] ?? "(unknown)";
}

/** Apply every migration in order to a fresh in-memory database. */
export function applyMigrations(
  root: string,
  profile: LedgerProfile = CORE_PROFILE,
): { db: Database; migrations: MigrationRecord[] } {
  const directory = join(root, profile.migrationsDir);
  const db = new Database(":memory:");
  const migrations: MigrationRecord[] = [];
  for (const file of readdirSync(directory)
    .filter((entry) => entry.endsWith(".sql"))
    .sort()) {
    const sql = readFileSync(join(directory, file), "utf8");
    db.exec(sql);
    const statements = splitSqlStatements(sql);
    migrations.push({
      file,
      statementCount: statements.length,
      insertStatements: statements.flatMap((statement) => {
        const table = insertTarget(statement);
        return table === undefined ? [] : [{ table, kind: "seed-or-backfill" as const }];
      }),
      sha256: createHash("sha256").update(sql).digest("hex"),
    });
  }
  return { db, migrations };
}

/** Apply the profile's migrations to a fresh database and describe the result. */
export function buildSchemaLedger(
  root: string,
  profile: LedgerProfile = CORE_PROFILE,
): SchemaLedger {
  const { db, migrations } = applyMigrations(root, profile);
  const ledger = describeSchema(db, migrations, profile);
  db.close();
  return ledger;
}

/**
 * Describe a database `applyMigrations` built. It only reads `sqlite_master`
 * and the PRAGMAs, and it leaves `db` open, so a caller that needs the raw
 * schema rows as well (the test's independent guard check) replays the
 * migrations once instead of twice.
 */
export function describeSchema(
  db: Database,
  migrations: MigrationRecord[],
  profile: LedgerProfile = CORE_PROFILE,
): SchemaLedger {
  const master = db
    .query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name")
    .all() as MasterRow[];
  const objects = master.filter((row) => !row.name.startsWith("sqlite_"));
  const tableRows = objects.filter((row) => row.type === "table");
  const triggerRows = objects.filter((row) => row.type === "trigger");

  const tables: TableRecord[] = tableRows.map((row) => {
    const sql = row.sql ?? "";
    const tail = sql.slice(sql.lastIndexOf(")") + 1);
    const columns = db.query(`PRAGMA table_info(${JSON.stringify(row.name)})`).all() as {
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }[];
    const foreignKeys = db.query(`PRAGMA foreign_key_list(${JSON.stringify(row.name)})`).all() as {
      table: string;
      from: string;
      to: string | null;
      on_update: string;
      on_delete: string;
    }[];
    const indexes = (
      db.query(`PRAGMA index_list(${JSON.stringify(row.name)})`).all() as {
        name: string;
        unique: number;
        origin: string;
        partial: number;
      }[]
    )
      .filter((index) => index.origin === "c")
      .map((index) => ({
        name: index.name,
        unique: index.unique === 1,
        partial: index.partial === 1,
        columns: (
          db.query(`PRAGMA index_info(${JSON.stringify(index.name)})`).all() as {
            name: string | null;
          }[]
        ).map((column) => column.name ?? "(expression)"),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const triggers = triggerRows
      .filter((trigger) => trigger.tbl_name === row.name)
      .map((trigger) => trigger.name)
      .sort();
    const entry = profile.classification[row.name];
    // A guard is a trigger that refuses every update (or delete) of the
    // table. One whose WHEN clause lets some through — `decision_revisions`
    // lets `superseded_by` be set once — is not, whatever its name says.
    const unconditional = new Set(
      triggerRows
        .filter(
          (trigger) =>
            trigger.tbl_name === row.name &&
            !/\sWHEN\s/iu.test(
              (trigger.sql ?? "").replaceAll(/--[^\n]*/gu, "").split(/\bBEGIN\b/iu)[0]!,
            ),
        )
        .map((trigger) => trigger.name),
    );
    const noUpdateTriggers = triggers.filter(
      (name) => name.endsWith("_no_update") && unconditional.has(name),
    );
    const noDeleteTriggers = triggers.filter(
      (name) => name.endsWith("_no_delete") && unconditional.has(name),
    );
    return {
      name: row.name,
      classification: entry?.classification ?? "unclassified-keep",
      planRow: entry?.planRow ?? "MISSING from scripts/core-schema-ledger.ts classification",
      strict: /\bSTRICT\b/iu.test(tail),
      withoutRowid: /WITHOUT\s+ROWID/iu.test(tail),
      columns: columns.map((column) => ({
        name: column.name,
        type: column.type,
        notNull: column.notnull === 1,
        default: column.dflt_value,
        pk: column.pk,
      })),
      primaryKey: columns
        .filter((column) => column.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((column) => column.name),
      foreignKeys: foreignKeys
        .map((key) => ({
          column: key.from,
          references: `${key.table}(${key.to ?? "rowid"})`,
          onDelete: key.on_delete,
          onUpdate: key.on_update,
        }))
        .sort(
          (a, b) => a.column.localeCompare(b.column) || a.references.localeCompare(b.references),
        ),
      indexes,
      triggers,
      noUpdateTriggers,
      noDeleteTriggers,
      appendOnly: noUpdateTriggers.length > 0 && noDeleteTriggers.length > 0,
      sqlSha256: digest(sql),
    };
  });

  const views = objects
    .filter((row) => row.type === "view")
    .map((row) => ({
      name: row.name,
      columns: (
        db.query(`PRAGMA table_info(${JSON.stringify(row.name)})`).all() as { name: string }[]
      ).map((column) => column.name),
      sqlSha256: digest(row.sql ?? ""),
    }));

  const triggers = triggerRows.map((row) => {
    const sql = row.sql ?? "";
    const match =
      /CREATE\s+TRIGGER\s+\S+\s+(?<timing>BEFORE|AFTER|INSTEAD\s+OF)\s+(?<event>INSERT|DELETE|UPDATE(?:\s+OF\s+[^\n]*?)?)\s+ON\b/iu.exec(
        sql,
      );
    return {
      name: row.name,
      table: row.tbl_name,
      timing: (match?.groups?.["timing"] ?? "unknown").toUpperCase().replaceAll(/\s+/gu, " "),
      event: (match?.groups?.["event"] ?? "unknown").toUpperCase().replaceAll(/\s+/gu, " "),
      sqlSha256: digest(sql),
    };
  });

  const indexes = objects
    .filter((row) => row.type === "index" && row.sql !== null)
    .map((row) => ({ name: row.name, table: row.tbl_name, sqlSha256: digest(row.sql ?? "") }));

  // Only the classifications this ledger reports, in the profile's order: the
  // CORE ledger keeps exactly the four keys it has always had.
  const byClassification = Object.fromEntries(
    profile.classifications.map((classification) => [classification, [] as string[]]),
  ) as Record<Classification, string[]>;
  for (const table of tables) (byClassification[table.classification] ??= []).push(table.name);

  return {
    generatedBy: "scripts/core-schema-ledger.ts",
    plan: profile.plan,
    migrationsDir: profile.migrationsDir,
    migrations,
    tables,
    views,
    triggers,
    indexes,
    summary: {
      tableCount: tables.length,
      viewCount: views.length,
      triggerCount: triggers.length,
      explicitIndexCount: indexes.length,
      byClassification,
      tablesWithoutAppendOnlyGuards: tables
        .filter((table) => !table.appendOnly)
        .map((table) => table.name),
      nonStrictTables: tables.filter((table) => !table.strict).map((table) => table.name),
      withoutRowidTables: tables.filter((table) => table.withoutRowid).map((table) => table.name),
      migrationsWithInserts: migrations
        .filter((migration) => migration.insertStatements.length > 0)
        .map((migration) => migration.file),
      schemaSha256: createHash("sha256")
        .update(objects.map((row) => `${row.type} ${row.name} ${row.sql ?? ""}`).join(""))
        .digest("hex"),
    },
  };
}

function list(values: readonly string[]): string {
  return values.length === 0 ? "—" : values.join(", ");
}

export function renderSchemaMarkdown(
  ledger: SchemaLedger,
  profile: LedgerProfile = CORE_PROFILE,
): string {
  const lines: string[] = [];
  lines.push(`# ${profile.name} schema ledger`);
  lines.push("");
  lines.push(
    `Generated by \`scripts/core-schema-ledger.ts\` by applying every migration in`,
    `\`${ledger.migrationsDir}\` to \`bun:sqlite\` and reading the schema back. Do not edit by hand:`,
    "`scripts/core-schema-ledger.test.ts` regenerates it and fails when this file and the migrations",
    "disagree, so a new migration has to update the ledger and the classification with it.",
  );
  lines.push("");
  lines.push(...profile.rule);
  lines.push("");
  lines.push(`Schema digest: \`${ledger.summary.schemaSha256}\``);
  lines.push("");

  lines.push("## Summary");
  lines.push("");
  lines.push(`- Migrations applied: ${ledger.migrations.length}`);
  lines.push(
    `- Tables: ${ledger.summary.tableCount} (all \`STRICT\`: ${ledger.summary.nonStrictTables.length === 0 ? "yes" : "no"})`,
  );
  lines.push(`- Views: ${ledger.summary.viewCount}`);
  lines.push(`- Triggers: ${ledger.summary.triggerCount}`);
  lines.push(`- Explicit indexes: ${ledger.summary.explicitIndexCount}`);
  lines.push(`- \`WITHOUT ROWID\` tables: ${list(ledger.summary.withoutRowidTables)}`);
  lines.push("");
  lines.push("| classification | count | tables |");
  lines.push("| --- | --- | --- |");
  for (const [classification, names] of Object.entries(ledger.summary.byClassification))
    lines.push(`| \`${classification}\` | ${names.length} | ${list(names)} |`);
  lines.push("");
  lines.push(
    "Tables without both an append-only `*_no_update` and `*_no_delete` guard (mutable by design —",
    "pointers, checkpoints, leases, configuration, and the READ-side projections):",
  );
  lines.push("");
  lines.push(`${list(ledger.summary.tablesWithoutAppendOnlyGuards)}`);
  lines.push("");

  lines.push("## Tables");
  lines.push("");
  lines.push(
    "| table | classification | plan row | STRICT | WITHOUT ROWID | append-only | `*_no_update` | `*_no_delete` | cols | FKs | idx | triggers |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const table of ledger.tables)
    lines.push(
      `| \`${table.name}\` | ${table.classification} | ${table.planRow} | ${table.strict ? "yes" : "**no**"} | ${table.withoutRowid ? "yes" : "no"} | ${table.appendOnly ? "yes" : "no"} | ${list(table.noUpdateTriggers)} | ${list(table.noDeleteTriggers)} | ${table.columns.length} | ${table.foreignKeys.length} | ${table.indexes.length} | ${table.triggers.length} |`,
    );
  lines.push("");
  lines.push(
    "Full column, foreign-key, index and trigger detail per table is in",
    `\`${profile.jsonPath}\`; the markdown keeps the retention decision readable.`,
  );
  lines.push("");

  lines.push("## Views");
  lines.push("");
  lines.push("| view | columns |");
  lines.push("| --- | --- |");
  for (const view of ledger.views) lines.push(`| \`${view.name}\` | ${list(view.columns)} |`);
  lines.push("");

  lines.push("## Migrations that INSERT rows");
  lines.push("");
  lines.push(
    "Chapter 06 §1 does not forbid `INSERT` in a migration; it forbids mixing schema, operational",
    "configuration, versioned reference claims and data repair. These are the migrations that write",
    "rows, listed so that the config work of 06 §3 and the backfill work of 06 §4 start from facts.",
  );
  lines.push("");
  lines.push("| migration | statements | rows written into |");
  lines.push("| --- | --- | --- |");
  for (const migration of ledger.migrations) {
    if (migration.insertStatements.length === 0) continue;
    const targets = [...new Set(migration.insertStatements.map((entry) => entry.table))].sort();
    lines.push(`| \`${migration.file}\` | ${migration.statementCount} | ${list(targets)} |`);
  }
  lines.push("");
  lines.push(
    `Migrations with no \`INSERT\`: ${list(
      ledger.migrations
        .filter((migration) => migration.insertStatements.length === 0)
        .map((migration) => migration.file),
    )}`,
  );
  return `${lines.join("\n").trimEnd()}\n`;
}

export async function main(root = REPO_ROOT): Promise<void> {
  for (const profile of [CORE_PROFILE, READ_PROFILE]) {
    const ledger = buildSchemaLedger(root, profile);
    await Bun.write(join(root, profile.jsonPath), `${JSON.stringify(ledger, null, 2)}\n`);
    await Bun.write(join(root, profile.markdownPath), renderSchemaMarkdown(ledger, profile));
    console.log(
      `wrote ${profile.jsonPath} and ${profile.markdownPath} (${ledger.summary.tableCount} tables, ${ledger.migrations.length} migrations)`,
    );
  }
}

if (import.meta.main) await main();
