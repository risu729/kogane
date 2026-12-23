-- ADR 0055. Every row witnesses one distinct use in an immutable seal.
-- Cluster by identifier for both live probes. The primary key also
-- excludes rowid replacement without a second copy of the lookup.
CREATE TABLE sealed_instrument_uses (
  identifier_id TEXT NOT NULL,
  identity_run_id TEXT NOT NULL REFERENCES identity_run_seals(identity_run_id),
  is_security INTEGER NOT NULL CHECK(is_security IN (0,1)),
  trade_unit_id TEXT,
  unit_id TEXT,
  witness_id TEXT NOT NULL REFERENCES identity_observations(id),
  CHECK(is_security=1 OR (trade_unit_id IS NULL AND unit_id IS NULL)),
  PRIMARY KEY(identifier_id,identity_run_id,is_security,witness_id)
) STRICT, WITHOUT ROWID;

-- Each companion role is unique per observation. Only the security role
-- states a denomination. Include every identifier because a later mapping
-- can promote a previously ineligible one.
CREATE VIEW instrument_use_references AS
SELECT u.identifier_id, o.identity_run_id, u.role='security' AS is_security,
       CASE WHEN u.role='security' THEN (
         SELECT t.identifier_id FROM identity_instrument_uses t
          WHERE t.identity_observation_id=o.id AND t.role='trade-unit'
       ) END AS trade_unit_id,
       CASE WHEN u.role='security' THEN (
         SELECT n.identifier_id FROM identity_instrument_uses n
          WHERE n.identity_observation_id=o.id AND n.role='unit'
       ) END AS unit_id,
       o.id AS witness_id
  FROM identity_observations o
  CROSS JOIN identity_instrument_uses u ON u.identity_observation_id=o.id;

CREATE VIEW instrument_use_inputs AS
SELECT identifier_id,identity_run_id,is_security,trade_unit_id,unit_id,
       min(witness_id) AS witness_id
  FROM instrument_use_references
 GROUP BY identifier_id,identity_run_id,is_security,trade_unit_id,unit_id;

-- Only the backfill walks history. Collapse before testing the seal.
-- A partially written run gets its entries atomically at its later seal.
INSERT INTO sealed_instrument_uses
  SELECT i.* FROM instrument_use_inputs i
  CROSS JOIN identity_run_seals s ON s.identity_run_id=i.identity_run_id;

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
CREATE TRIGGER sealed_instrument_uses_no_update BEFORE UPDATE ON sealed_instrument_uses
BEGIN SELECT RAISE(ABORT,'sealed_instrument_use_immutable'); END;
CREATE TRIGGER sealed_instrument_uses_no_delete BEFORE DELETE ON sealed_instrument_uses
BEGIN SELECT RAISE(ABORT,'sealed_instrument_use_immutable'); END;

CREATE TRIGGER sealed_instrument_uses_on_seal AFTER INSERT ON identity_run_seals
BEGIN
  INSERT INTO sealed_instrument_uses
    SELECT * FROM instrument_use_inputs WHERE identity_run_id=NEW.identity_run_id;
END;
