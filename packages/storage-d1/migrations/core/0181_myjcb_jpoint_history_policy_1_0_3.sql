-- ADR 0107, amendment 2026-12-25. The point history reader admits the header
-- of a debit card's own J-POINT page. Advance the exact pin of 0165,
-- preserving every operator-selected policy. The trigger records
-- 2026-12-25T00:00:00Z.
UPDATE dataset_snapshot_policies
SET required_parser_version='1.0.3', updated_at_ms=1798156800000
WHERE source_id='myjcb' AND dataset='jpoint-history'
  AND parser_name='myjcb-jpoint-history' AND policy_id='coverage-v1'
  AND policy_version=1 AND required_parser_version='1.0.2'
  AND replaces_previous_on_complete_empty=0 AND unit_scope='unit'
  AND snapshot_selection=1 AND updated_at_ms=1798070400000;
