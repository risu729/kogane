-- ADR 0055. Part 4 of 4 of the references of the seals older than 0146, by
-- identity run id. D1 gives one migration file 30 seconds in all, and in one
-- part the read alone took 11. A run with no seal yet adds its own at its seal.
INSERT INTO sealed_instrument_uses
  SELECT i.* FROM instrument_use_inputs i
  CROSS JOIN identity_run_seals s ON s.identity_run_id=i.identity_run_id
  WHERE i.identity_run_id>='ir_c'
  ON CONFLICT(identifier_id,identity_run_id,is_security,witness_id) DO NOTHING;

-- Created after the backfill, which reads the same immutable rows it checks.
-- Check the exact witnessed tuple by observation id and reject any second
-- copy, even if it cites a different observation. After a complete seal all
-- possible valid tuples already exist. The source rows cannot be changed.
CREATE TRIGGER sealed_instrument_uses_provenance BEFORE INSERT ON sealed_instrument_uses
WHEN NOT EXISTS (SELECT 1 FROM identity_run_seals s WHERE s.identity_run_id=NEW.identity_run_id)
  -- Select the witness's at most four non-null identifiers before testing
  -- membership. An equality inside the subquery lets a planner without
  -- statistics walk every historical use of a popular currency per seal.
  OR NEW.identifier_id NOT IN (
    SELECT i.identifier_id FROM instrument_use_references i
     WHERE i.witness_id=NEW.witness_id AND i.identity_run_id=NEW.identity_run_id
       AND i.is_security=NEW.is_security AND i.trade_unit_id IS NEW.trade_unit_id
       AND i.unit_id IS NEW.unit_id)
  OR EXISTS (
    SELECT 1 FROM sealed_instrument_uses x
     WHERE x.identifier_id=NEW.identifier_id AND x.identity_run_id=NEW.identity_run_id
       AND x.is_security=NEW.is_security
       AND (x.witness_id=NEW.witness_id OR
            (x.trade_unit_id IS NEW.trade_unit_id AND x.unit_id IS NEW.unit_id)))
BEGIN SELECT RAISE(ABORT,'sealed_instrument_use_invalid'); END;
