-- Recruit Point member balance inquiry (ADR 0142). This registers evidence
-- vocabulary only. No producer, account or scheduled job is authorized here.
INSERT INTO sources (id, provider, display_name)
VALUES ('recruit-point', 'Recruit', 'Recruit Point');

-- One successful run, one complete balance view. Never clear a previous view
-- on missing rows or a failed query. The local mirror imports this row only.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'recruit-point', 'balances', 'recruit-point-balances', 'coverage-v1', '1.0.0',
  0, 'run', 1, 1797811200000
);

INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES (
  'program:recruit-point', 'institution:recruit', 'recruit-point', 'recruit-point',
  'points:recruit-point', 'reward-points', '["docs/sources/recruit-point.md"]',
  'recruit-point-displayed-balances-v1', '2026-12-21T15:35:00.000Z'
);

-- The common displayed expiry is a direct observation. The earliest date on
-- a restricted site row does not determine how many points expire that day.
INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES (
  'rule:recruit-point:validity', 'v1', 'unsupported', 'program:recruit-point',
  '{"bucketKinds":["unclassified","restricted"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL, '["docs/sources/recruit-point.md"]',
  'needs-rule-verification', '2026-12-21T15:35:00.000Z'
);
