-- Mercari sales in the existing Mercari family source (ADR 0149).
-- A complete unit can supply a partial historical window. It can never
-- supersede a balance, establish a payout or clear prior activity.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'mercari-family', 'sales-history', 'mercari-sales-history', 'coverage-v1', NULL,
  0, 'unit', 0, 1797811200000
);
