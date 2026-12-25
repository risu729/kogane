-- The St.George parsers read the snapshot that carries the searched history
-- (2026-12-25). The balances are read as before; the release bumps their shared
-- version. Advance the exact pin of 0084, preserving an operator-selected
-- policy. The trigger records 2026-12-25T00:00:00Z.
UPDATE dataset_snapshot_policies
SET required_parser_version='1.1.0', updated_at_ms=1798156800000
WHERE source_id='st-george' AND dataset='account-snapshot'
  AND parser_name='st-george-balances' AND policy_id='coverage-v1'
  AND required_parser_version='1.0.1';
