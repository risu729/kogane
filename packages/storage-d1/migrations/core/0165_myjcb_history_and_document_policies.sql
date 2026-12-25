-- ADR 0107, amendment 2026-12-24. The point history reader admits every row
-- status the page lists, and the original-file check any CSV line break.
-- Advance the exact pins on the unchanged 0094 and 0101 defaults, preserving
-- every operator-selected policy. The trigger records 2026-12-24T00:00:00Z.
UPDATE dataset_snapshot_policies
SET required_parser_version='1.0.2', updated_at_ms=1798070400000
WHERE source_id='myjcb' AND dataset='jpoint-history'
  AND parser_name='myjcb-jpoint-history' AND policy_id='coverage-v1'
  AND policy_version=1 AND required_parser_version='1.0.1'
  AND replaces_previous_on_complete_empty=0 AND unit_scope='unit'
  AND snapshot_selection=1 AND updated_at_ms=1794268800000;

UPDATE dataset_snapshot_policies
SET required_parser_version='1.0.2', updated_at_ms=1798070400000
WHERE source_id='myjcb' AND dataset IN ('credit-csv','credit-pdf','credit-ofx')
  AND parser_name='myjcb-statement-document-metadata' AND policy_id='coverage-v1'
  AND policy_version=1 AND required_parser_version='1.0.1'
  AND replaces_previous_on_complete_empty=0 AND unit_scope='unit'
  AND snapshot_selection=0 AND updated_at_ms=0;
