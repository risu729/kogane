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

-- Every seal from here on adds its own references. 0147 to 0150 add those of
-- the older seals, so a seal made between two of the files is not missed.
CREATE TRIGGER sealed_instrument_uses_on_seal AFTER INSERT ON identity_run_seals
BEGIN
  INSERT INTO sealed_instrument_uses
    SELECT * FROM instrument_use_inputs WHERE identity_run_id=NEW.identity_run_id;
END;

CREATE TRIGGER sealed_instrument_uses_no_update BEFORE UPDATE ON sealed_instrument_uses
BEGIN SELECT RAISE(ABORT,'sealed_instrument_use_immutable'); END;
CREATE TRIGGER sealed_instrument_uses_no_delete BEFORE DELETE ON sealed_instrument_uses
BEGIN SELECT RAISE(ABORT,'sealed_instrument_use_immutable'); END;
