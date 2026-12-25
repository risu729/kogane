-- The Smart EX usage history: purchases, cancellations and refund fees
-- (ADR 0155). A capture is a window of the last 15 months, so only its unit
-- eligibility is set. It never replaces a balance or clears earlier rows.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'smart-ex', 'usage-history', 'smart-ex-usage-history', 'coverage-v1', NULL,
  0, 'unit', 0, 1798070400000
);
