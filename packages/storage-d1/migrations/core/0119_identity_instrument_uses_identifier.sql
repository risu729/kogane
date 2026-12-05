-- Look up the identity observations that use an instrument identifier, by the
-- identifier (2026-12-05). The preferred-name read
-- (`packages/application/src/query/preferred-instrument-names.ts`) asks, per
-- requested identifier, whether any SBI Securities identity observation uses
-- it as a `security` before it walks `current_identity_observations`. Without
-- this index the only key of `identity_instrument_uses` is
-- (identity_observation_id, role), so that question scanned the table; with
-- it, it is one index seek per identifier. Adds no row and changes no table.
CREATE INDEX identity_instrument_uses_identifier ON identity_instrument_uses(identifier_id,role);
