-- ADR 0055. Part 2 of 4 of the references of the seals older than 0147, by
-- identity run id. D1 gives one migration file 30 seconds in all, and in one
-- part the read alone took 11. A run with no seal yet adds its own at its seal.
INSERT INTO sealed_instrument_uses
  SELECT i.* FROM instrument_use_inputs i
  CROSS JOIN identity_run_seals s ON s.identity_run_id=i.identity_run_id
  WHERE i.identity_run_id>='ir_4' AND i.identity_run_id<'ir_8'
  ON CONFLICT(identifier_id,identity_run_id,is_security,witness_id) DO NOTHING;
