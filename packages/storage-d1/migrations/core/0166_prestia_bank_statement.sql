-- PRESTIA statement PDFs (ADR 0042 amendment 2026-12-24). Each statement is its
-- own unit, so one that can't be read leaves the balance, the activity and the
-- other statements publishable. A statement is never a replacement snapshot.
-- An existing operator row wins over this new default eligibility-only row.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection,
  updated_at_ms
) VALUES (
  'prestia', 'prestia-bank-statement-pdf', 'prestia-bank-statement',
  'coverage-v1', NULL, 0, 'unit', 0, 1798070400000
);
