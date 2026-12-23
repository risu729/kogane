-- d POINT CLUB member inquiry projections (ADR 0143). Register the source
-- for evidence only. No producer, dispatch or schedule is added here.
INSERT INTO sources (id, provider, display_name)
 VALUES ('d-point', 'NTT DOCOMO', 'd POINT CLUB');

-- Only the two displayed figures and their arithmetic difference constitute
-- a balance snapshot. A history window is no snapshot: only eligibility is set.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES
 ('d-point', 'balance', 'd-point-balance', 'coverage-v1', '1.0.0', 0, 'unit', 1, 1797811200000),
 ('d-point', 'history', 'd-point-history', 'coverage-v1', NULL, 0, 'unit', 0, 1797811200000);

INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES
 ('program:d-point', 'institution:ntt-docomo', 'd-point', 'd-point', 'points:d-point', 'reward-points',
  '["docs/sources/d-point.md"]', 'd-point-observed-balance-v1', '2026-12-21T15:43:00.000Z');

-- The validity change is documented, but eligible activity and the class of
-- each future loss are unresolved. No deadline may be calculated.
INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES
 ('rule:d-point:validity', 'v1', 'unsupported', 'program:d-point',
  '{"bucketKinds":["regular","restricted","unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL,
  '["docs/sources/d-point.md"]', 'needs-rule-verification', '2026-12-21T15:43:00.000Z');
