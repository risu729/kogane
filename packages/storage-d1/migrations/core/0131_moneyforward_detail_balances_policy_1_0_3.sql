-- ADR 0103. The detail reader now recognizes dated card payments while
-- retaining only the existing bank and point measures. Advance the exact pin
-- on the unchanged 0111 default, preserving every operator-selected policy.
-- The revision trigger records the change on 2026-12-21T00:00:00Z.
UPDATE dataset_snapshot_policies
SET required_parser_version='1.0.3', updated_at_ms=1797811200000
WHERE source_id='moneyforward-me' AND dataset='account-detail'
  AND parser_name='moneyforward-detail-balances' AND policy_id='coverage-v1'
  AND policy_version=1 AND required_parser_version='1.0.2'
  AND replaces_previous_on_complete_empty=0 AND unit_scope='run'
  AND snapshot_selection=1 AND updated_at_ms=1795910400000;
