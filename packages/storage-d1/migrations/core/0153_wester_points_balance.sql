-- WESTER is already a provider in CORE 0002. Only the displayed point
-- inquiry is covered. No wallet balance, producer or schedule is authorized.
-- An incomplete inquiry must not supersede a complete snapshot (ADR 0145).
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'wester', 'points-balance', 'wester-points-balance', 'coverage-v1', '1.0.0',
  0, 'run', 1, 1797811200000
);

INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES (
  'program:wester', 'institution:jr-west', 'wester', 'wester',
  'points:wester', 'reward-points', '["docs/sources/wester.md"]',
  'wester-displayed-balance-v1', '2026-12-21T16:38:00.000Z'
);

-- The observed through-days apply to remaining basic amounts. Neither
-- a grant date nor an activity-based extension can be reconstructed.
INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES (
  'rule:wester:validity', 'v1', 'unsupported', 'program:wester',
  '{"bucketKinds":["regular","restricted","unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL, '["docs/sources/wester.md"]',
  'needs-rule-verification', '2026-12-21T16:38:00.000Z'
);
