-- `moneyforward-detail-balances` 1.0.2 accepts the card detail summary the
-- 2026-11-28 capture showed (asset total, premium-gated debt total, then the
-- undetermined payment; docs/sources/moneyforward.md). 1.0.1 refused that page,
-- so no card point balance was published from it. Membership pins the reader
-- version exactly (packages/parsers/src/snapshot-query.ts), so the shipped
-- default 0091 wrote advances with it; every operator choice is retained.
--
-- Nothing else changes. `updated_at_ms` is the day this migration was written
-- (2026-11-29T00:00:00Z). The 0038 trigger bumps the source revision, as for
-- any policy change.
UPDATE dataset_snapshot_policies
SET required_parser_version='1.0.2', updated_at_ms=1795910400000
WHERE source_id='moneyforward-me' AND dataset='account-detail'
  AND parser_name='moneyforward-detail-balances' AND policy_id='coverage-v1'
  AND policy_version=1 AND required_parser_version='1.0.1'
  AND replaces_previous_on_complete_empty=0 AND unit_scope='run'
  AND snapshot_selection=1 AND updated_at_ms=1794268800000;
