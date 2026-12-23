-- One online Gold Point membership (ADR 0144). No account, collector,
-- producer or schedule is authorized by registering the source.
INSERT INTO sources (id, provider, display_name)
VALUES ('yodobashi', 'Yodobashi', 'Yodobashi Gold Point');

-- A complete, successful account-page inquiry is indivisible. An empty
-- history or a partial run cannot replace a previous point balance.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'yodobashi', 'balance', 'yodobashi-balance', 'coverage-v1', '1.0.0',
  0, 'run', 1, 1797811200000
);

INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES (
  'program:yodobashi', 'institution:yodobashi', 'yodobashi', 'yodobashi',
  'points:yodobashi', 'reward-points', '["docs/sources/yodobashi.md"]',
  'yodobashi-displayed-balance-v1', '2026-12-21T16:14:00.000Z'
);

-- A displayed date is evidence. A complete history of qualifying additions
-- and a calculation of the next renewal are unavailable.
INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES (
  'rule:yodobashi:validity', 'v1', 'unsupported', 'program:yodobashi',
  '{"bucketKinds":["unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL, '["docs/sources/yodobashi.md"]',
  'needs-rule-verification', '2026-12-21T16:14:00.000Z'
);
