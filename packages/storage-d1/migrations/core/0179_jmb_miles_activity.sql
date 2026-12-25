-- The JMB mileage activity, one unit per month (ADR 0156). A month never
-- replaces a balance, so only its unit eligibility is set.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'jal', 'miles-activity', 'jal-mileage-bank-miles-activity', 'coverage-v1', NULL,
  0, 'unit', 0, 1798156800000
);
-- A run can now fail in one month and still hold a complete balance. Advance
-- the exact pin and keep every operator-selected policy.
UPDATE dataset_snapshot_policies
SET required_parser_version='2.1.0', unit_scope='unit', updated_at_ms=1798156800000
WHERE source_id='jal' AND dataset='miles-balance'
  AND parser_name='jal-mileage-bank-miles-balance' AND policy_id='coverage-v1'
  AND policy_version=1 AND required_parser_version='2.0.0'
  AND replaces_previous_on_complete_empty=0 AND unit_scope='run'
  AND snapshot_selection=1 AND updated_at_ms=1798070400000;
