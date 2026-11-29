-- smbc-foreign-ordinary-balance 0.2.0 keeps the foreign account the detail
-- request selected (`extra._kogane.bankAccount`). Its observations are
-- otherwise unchanged. Advance only the shipped 0096 default; retain every
-- operator choice. No evidence is edited.
UPDATE dataset_snapshot_policies
SET required_parser_version = '0.2.0', updated_at_ms = 1795910400000
WHERE source_id = 'smbc-bank' AND dataset = 'foreign-ordinary-aud-balance'
  AND parser_name = 'smbc-foreign-ordinary-balance' AND policy_id = 'coverage-v1'
  AND policy_version = 1 AND required_parser_version = '0.1.2'
  AND replaces_previous_on_complete_empty = 0 AND unit_scope = 'unit'
  AND snapshot_selection = 1 AND updated_at_ms = 1794268800000;
