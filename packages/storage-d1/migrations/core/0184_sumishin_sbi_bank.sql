-- ドコモSMTBネット銀行 is already a provider in CORE 0002 as sumishin-sbi-bank.
-- The balance page is a snapshot. A statement month never replaces a balance,
-- so only its unit eligibility is set (ADR 0161). No producer, dispatch or
-- schedule is added here.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES
 ('sumishin-sbi-bank', 'balance', 'sumishin-sbi-bank-balance', 'coverage-v1', '1.0.0', 0, 'unit', 1, 1798156800000),
 ('sumishin-sbi-bank', 'activity', 'sumishin-sbi-bank-activity', 'coverage-v1', NULL, 0, 'unit', 0, 1798156800000);
