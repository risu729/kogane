-- The role a rule mapping revision's plan gave its source account (ADR 0012
-- amendment 2026-12-01, #1599). `accounts` keeps the role and status of the
-- first identity run that wrote the entity, and `account_mappings` has a label
-- and status but no role, so a reference a later policy reclassified (the
-- SMBC AUD deposit, ADR 0118) still read `source-account` wherever the role
-- was asked. The identity store writes one row per rule revision whose plan
-- it applies, including a current rule revision written before this table at
-- the same policy version, reason, entity, label and status. A manual
-- revision has no row: it maps onto an entity, and that entity's role is its
-- role. Append-only like every identity table; nothing else changes.
CREATE TABLE account_mapping_roles (
 account_mapping_id TEXT PRIMARY KEY REFERENCES account_mappings(id),
 role TEXT NOT NULL CHECK(length(role) BETWEEN 1 AND 64)
) STRICT;
CREATE TRIGGER account_mapping_roles_rule_only BEFORE INSERT ON account_mapping_roles
WHEN NOT EXISTS(SELECT 1 FROM account_mappings WHERE id=NEW.account_mapping_id AND method='rule')
BEGIN SELECT RAISE(ABORT,'account_mapping_role_invalid'); END;
CREATE TRIGGER account_mapping_roles_no_update BEFORE UPDATE ON account_mapping_roles BEGIN SELECT RAISE(ABORT,'identity is append-only'); END;
CREATE TRIGGER account_mapping_roles_no_delete BEFORE DELETE ON account_mapping_roles BEGIN SELECT RAISE(ABORT,'identity is append-only'); END;
CREATE TRIGGER account_mapping_roles_no_replace BEFORE INSERT ON account_mapping_roles WHEN EXISTS(SELECT 1 FROM account_mapping_roles WHERE account_mapping_id=NEW.account_mapping_id) BEGIN SELECT RAISE(ABORT,'identity replacement is forbidden'); END;
-- The rowid guard of migration 0106: an `INSERT OR REPLACE` naming a stored
-- rowid would otherwise delete the row past the guard above.
CREATE TRIGGER account_mapping_roles_no_replace_rowid BEFORE INSERT ON account_mapping_roles
WHEN EXISTS(SELECT 1 FROM account_mapping_roles WHERE rowid=NEW.rowid)
BEGIN SELECT RAISE(ABORT,'account_mapping_roles replacement is forbidden'); END;
