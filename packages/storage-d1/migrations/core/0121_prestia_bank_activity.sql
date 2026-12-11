-- PRESTIA deposit-account activity (ADR 0042 amendment 2026-12-10). Each
-- account's 180-day history is its own unit, so one failed account leaves the
-- balance summary and the other accounts publishable. Opt only the shipped
-- balance policy into unit eligibility and the reader that admits it; an
-- operator-selected version, scope or timestamp is preserved. No evidence is
-- edited.
UPDATE dataset_snapshot_policies
SET unit_scope = 'unit', required_parser_version = '1.0.2', updated_at_ms = 1796860800000
WHERE source_id = 'prestia' AND dataset = 'prestia-bank-balance-html'
  AND parser_name = 'prestia-bank-balances'
  AND policy_id = 'coverage-v1' AND policy_version = 1
  AND required_parser_version = '1.0.1'
  AND replaces_previous_on_complete_empty = 0
  AND unit_scope = 'run' AND snapshot_selection = 1 AND updated_at_ms = 1794096000000;

-- Transaction windows are never replacement snapshots. An existing operator
-- row wins over this new default eligibility-only row.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection,
  updated_at_ms
) VALUES (
  'prestia', 'prestia-bank-activity-html', 'prestia-bank-activity',
  'coverage-v1', NULL, 0, 'unit', 0, 1796860800000
);
