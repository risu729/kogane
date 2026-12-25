-- Version 1.0.1 reads the full-width payment count and the month note that
-- every ordinary line of a confirmed statement carries (ADR 0148, amendment
-- 2026-12-24). No capture of this source was stored under 1.0.0.
UPDATE dataset_snapshot_policies
SET required_parser_version='1.0.1', updated_at_ms=1798070400000
WHERE source_id='mufg-card' AND dataset IN ('billing-overview','confirmed-usage')
  AND parser_name='mufg-card-' || dataset AND policy_id='coverage-v1'
  AND policy_version=1 AND required_parser_version='1.0.0'
  AND replaces_previous_on_complete_empty=0 AND unit_scope='unit'
  AND snapshot_selection=1 AND updated_at_ms=1797811200000;
