-- EPOS Net inquiry projections (ADR 0141). Complete refers only to the
-- captured container. An empty month cannot retire a previously populated
-- month. Rolling payment history is an eligibility-only transaction window.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES
 ('epos', 'monthly-usage', 'epos-monthly-usage', 'coverage-v1', '1.0.0', 0, 'unit', 1, 1797811200000),
 ('epos', 'payments', 'epos-payments', 'coverage-v1', '1.0.0', 0, 'unit', 1, 1797811200000),
 ('epos', 'payment-history', 'epos-payment-history', 'coverage-v1', NULL, 0, 'unit', 0, 1797811200000),
 ('epos', 'points', 'epos-points', 'coverage-v1', '1.0.0', 0, 'unit', 1, 1797811200000),
 ('epos', 'prepaid-balance', 'epos-prepaid-balance', 'coverage-v1', '1.0.0', 0, 'unit', 1, 1797811200000);

-- The member point total has its own counting unit. The prepaid account
-- reports yen. Neither observation states any applicable deadline.
INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES
 ('program:epos', 'institution:epos', 'epos', 'epos', 'points:epos', 'reward-points',
  '["docs/sources/epos.md"]', 'epos-observed-total-v1', '2026-12-21T15:05:00.000Z'),
 ('program:epos-prepaid', 'institution:epos', 'epos-prepaid', 'epos', 'JPY', 'prepaid-balance',
  '["docs/sources/epos.md"]', 'epos-observed-prepaid-v1', '2026-12-21T15:05:00.000Z');

INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES
 ('rule:epos:validity', 'v1', 'unsupported', 'program:epos',
  '{"bucketKinds":["unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL,
  '["docs/sources/epos.md"]', 'needs-rule-verification', '2026-12-21T15:05:00.000Z'),
 ('rule:epos-prepaid:validity', 'v1', 'unsupported', 'program:epos-prepaid',
  '{"bucketKinds":["regular"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL,
  '["docs/sources/epos.md"]', 'needs-rule-verification', '2026-12-21T15:05:00.000Z');
