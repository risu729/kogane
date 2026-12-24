-- Smart EX is already a provider in CORE 0002. Only the two EX point pages are
-- covered (ADR 0153). No producer, dispatch or schedule is added here.
-- The displayed total and its two parts are a balance snapshot. A history
-- month is a window, so only its unit eligibility is set.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES
 ('smart-ex', 'points-balance', 'smart-ex-points-balance', 'coverage-v1', '1.0.0', 0, 'unit', 1, 1798070400000),
 ('smart-ex', 'points-history', 'smart-ex-points-history', 'coverage-v1', NULL, 0, 'unit', 0, 1798070400000);

INSERT INTO reward_programs (
  program_id, institution_ref, program_ref, source_id, unit_ref, holding_kind,
  terms_evidence_refs_json, release_id, recorded_at
) VALUES
 ('program:ex-point', 'institution:jr-central', 'ex-point', 'smart-ex', 'points:ex-point', 'reward-points',
  '["docs/sources/smart-ex.md"]', 'ex-point-displayed-balance-v1', '2026-12-24T15:00:00.000Z');

-- The page dates the remaining points. Which activity sets or moves those
-- dates was not checked, so no deadline may be calculated.
INSERT INTO expiry_rules (
  rule_id, version, family, program_id, applicability_json,
  qualifying_activity_policy_ref, deadline_calendar_ref, priority_policy_ref,
  evidence_refs_json, verification, recorded_at
) VALUES
 ('rule:ex-point:validity', 'v1', 'unsupported', 'program:ex-point',
  '{"bucketKinds":["regular","restricted","unclassified"],"tiers":null,"validPeriod":null}',
  NULL, 'Asia/Tokyo:end-of-day:assumed', NULL,
  '["docs/sources/smart-ex.md"]', 'needs-rule-verification', '2026-12-24T15:00:00.000Z');
