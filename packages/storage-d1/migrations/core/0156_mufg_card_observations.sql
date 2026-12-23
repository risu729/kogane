-- My Digital Connect, ADR 0148. The alias is part of every unit. A
-- confirmed detail covers one payment month, not the purchase calendar.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES
 ('mufg-card','billing-overview','mufg-card-billing-overview','coverage-v1','1.0.0',0,'unit',1,1797811200000),
 ('mufg-card','confirmed-usage','mufg-card-confirmed-usage','coverage-v1','1.0.0',0,'unit',1,1797811200000);

-- Scope the exchangeable display to the issuer. The layout alone cannot
-- identify a Global Point Wallet balance or eligible redemption lots.
INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES (
  'program:mufg-card-exchangeable', 'institution:mufg-card', 'mdc-exchangeable', 'mufg-card',
  'points:mdc-exchangeable', 'reward-points', '["docs/sources/mufg-card.md"]',
  'mdc-exchangeable-display-v1', '2026-12-21T16:51:00.000Z'
);

INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES (
  'rule:mufg-card-exchangeable:validity', 'v1', 'unsupported', 'program:mufg-card-exchangeable',
  '{"bucketKinds":["unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL, '["docs/sources/mufg-card.md"]',
  'needs-rule-verification', '2026-12-21T16:51:00.000Z'
);
