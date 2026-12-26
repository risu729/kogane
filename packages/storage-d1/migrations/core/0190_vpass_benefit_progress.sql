-- The yearly benefit progress of each card (ADR 0105 amendment 2026-12-24).
-- A card without the benefit states so, and that complete, empty answer
-- replaces the card's previous progress.
INSERT OR IGNORE INTO dataset_snapshot_policies (
  source_id, dataset, parser_name, policy_id, required_parser_version,
  replaces_previous_on_complete_empty, unit_scope, snapshot_selection, updated_at_ms
) VALUES
 ('vpass', 'benefit-progress', 'vpass-benefit-progress', 'coverage-v1', NULL, 1, 'unit', 1, 1798070400000);
