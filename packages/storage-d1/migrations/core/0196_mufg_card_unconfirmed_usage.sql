-- The lines of My Digital Connect's unconfirmed month, one unit per card and
-- payment month (ADR 0148). Transactions picks the capture to list, so only the
-- unit eligibility is set.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES (
  'mufg-card', 'unconfirmed-usage', 'mufg-card-unconfirmed-usage', 'coverage-v1', NULL,
  0, 'unit', 0, 1798502400000
);
