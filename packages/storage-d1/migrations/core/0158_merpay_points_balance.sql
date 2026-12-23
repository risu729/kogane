-- One complete points inquiry on the existing family source (ADR 0150).
-- A sale, wallet movement or linked d POINT balance cannot stand in for it.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'mercari-family', 'points-balance', 'merpay-points-balance', 'coverage-v1', '1.0.0',
  0, 'run', 1, 1797811200000
);

INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES (
  'program:merpay-points', 'institution:merpay', 'merpay-points', 'mercari-family',
  'points:merpay', 'reward-points', '["docs/sources/mercari-family.md"]',
  'merpay-displayed-points-v1', '2026-12-21T17:22:00.000Z'
);

-- Dated rows are observations. No expiry time or renewal is inferred.
INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES (
  'rule:merpay-points:validity', 'v1', 'unsupported', 'program:merpay-points',
  '{"bucketKinds":["unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL, '["docs/sources/mercari-family.md"]',
  'needs-rule-verification', '2026-12-21T17:22:00.000Z'
);
