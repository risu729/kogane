-- One PontaWeb balance (ADR 0146). No account, collector,
-- producer or schedule is authorized by registering the source.
INSERT INTO sources (id, provider, display_name)
VALUES ('ponta', 'Loyalty Marketing', 'Ponta');

-- A complete, successful account-page inquiry is indivisible. An empty
-- history or a partial run cannot replace a previous point balance.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'ponta', 'balance', 'ponta-balance', 'coverage-v1', '1.0.0',
  0, 'run', 1, 1797811200000
);

INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES (
  'program:ponta', 'institution:loyalty-marketing', 'ponta', 'ponta',
  'points:ponta', 'reward-points', '["docs/sources/ponta.md"]',
  'ponta-displayed-balance-v1', '2026-12-21T16:44:00.000Z'
);

-- The aggregate date cannot establish membership linkage, the quantity
-- of an expiry lot, qualifying activity or a particular renewal rule.
INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES (
  'rule:ponta:validity', 'v1', 'unsupported', 'program:ponta',
  '{"bucketKinds":["unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL, '["docs/sources/ponta.md"]',
  'needs-rule-verification', '2026-12-21T16:44:00.000Z'
);
