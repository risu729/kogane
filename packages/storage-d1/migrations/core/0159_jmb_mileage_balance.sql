-- One JMB valid-mile summary on the existing JAL source (ADR 0151).
-- Wallet snapshots, qualification status and history have no role here.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'jal', 'miles-balance', 'jal-mileage-bank-miles-balance', 'coverage-v1', '1.0.0',
  0, 'run', 1, 1797811200000
);

INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES (
  'program:jal-mileage-bank', 'institution:jal', 'jal-mileage-bank', 'jal',
  'miles:jal-mileage-bank', 'reward-points', '["docs/sources/jal.md"]',
  'jmb-valid-miles-v1', '2026-12-21T17:36:00.000Z'
);

-- The general month-end rule has status and card exceptions. Neither
-- the member's eligibility nor earning days appear in this projection.
INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES (
  'rule:jal-mileage-bank:validity', 'v1', 'unsupported', 'program:jal-mileage-bank',
  '{"bucketKinds":["unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL, '["docs/sources/jal.md"]',
  'needs-rule-verification', '2026-12-21T17:36:00.000Z'
);
