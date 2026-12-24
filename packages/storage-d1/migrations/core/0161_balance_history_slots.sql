-- ADR 0129, amendment of 2026-12-24, part C (issue #1491): the balance slots
-- and the parsers that write positions.
--
-- The scheduled balance and position reads take the published parses of every
-- parser no snapshot policy governs, because such a parser's whole published
-- history is current. For balances only the newest row of each slot can be the
-- latest one, and for positions most of those parsers never wrote a row. This
-- migration adds what lets both reads start from the rows that can match:
--
--   balance_history_slots             one row per (parser, source, fetch unit,
--                                     account, metric, instrument) that ever
--                                     had a balance observation
--   idx_balance_observations_newest   the balances of an account, metric and
--                                     instrument, newest first
--   position_parsers                  the parsers that ever wrote a position
--
-- packages/read-model/src/snapshot-memo.ts reads them. A row only says where
-- to look: the read still decides what is current from the evidence. None of
-- the tables is evidence or a projection input, so they are outside the
-- source-revision ledger (packages/read-model/src/source-revision.ts,
-- REVISION_EXCLUDED_TABLES). Additive only: no existing table, view, trigger
-- or row is altered, and a Worker build that predates this migration never
-- names what it adds.

-- `unit_key` is '' for an artifact without a fetch unit (fetch_units allows no
-- empty key). Slots are registered with their first observation, published or
-- not, and never removed. A migration that rewrites fetch_units.unit_key (0063
-- did) must run the backfill below again, or the read never looks at the
-- balances under the new keys.
CREATE TABLE balance_history_slots (
  parser_name TEXT NOT NULL,
  source_id TEXT NOT NULL,
  unit_key TEXT NOT NULL,
  source_account TEXT NOT NULL,
  metric TEXT NOT NULL,
  instrument TEXT NOT NULL,
  PRIMARY KEY(parser_name,source_id,unit_key,source_account,metric,instrument)
) STRICT, WITHOUT ROWID;

-- A slot already registered is skipped by NOT EXISTS, not by INSERT OR IGNORE:
-- a trigger's conflict clause gives way to the firing statement's (0108).
CREATE TRIGGER balance_observations_register_history_slot AFTER INSERT ON balance_observations
BEGIN
  INSERT INTO balance_history_slots(parser_name,source_id,unit_key,source_account,metric,instrument)
  SELECT slot.* FROM (
    SELECT p.parser_name, a.source_id, coalesce(u.unit_key,'') AS unit_key,
           NEW.source_account AS source_account, NEW.metric AS metric, NEW.instrument AS instrument
    FROM parse_runs p JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
    LEFT JOIN fetch_units u ON u.id=a.fetch_unit_id
    WHERE p.id=NEW.parse_run_id
  ) slot
  WHERE NOT EXISTS (SELECT 1 FROM balance_history_slots registered
                    WHERE registered.parser_name=slot.parser_name
                      AND registered.source_id=slot.source_id
                      AND registered.unit_key=slot.unit_key
                      AND registered.source_account=slot.source_account
                      AND registered.metric=slot.metric
                      AND registered.instrument=slot.instrument);
END;

-- Every slot that already had an observation. OR IGNORE: the trigger above may
-- already have registered one that was written since.
INSERT OR IGNORE INTO balance_history_slots(parser_name,source_id,unit_key,source_account,metric,instrument)
SELECT DISTINCT p.parser_name, a.source_id, coalesce(u.unit_key,''),
       b.source_account, b.metric, b.instrument
FROM balance_observations b
JOIN parse_runs p ON p.id=b.parse_run_id
JOIN fetch_artifacts a ON a.id=p.fetch_artifact_id
LEFT JOIN fetch_units u ON u.id=a.fetch_unit_id;

-- The walk's order: the balance read ranks a history parser's rows by this
-- time first. Partial on a condition that always holds and that only the walk
-- states, so that no other statement's plan moves to this index.
CREATE INDEX idx_balance_observations_newest
  ON balance_observations (source_account, metric, instrument, coalesce(as_of, observed_at, '') DESC, id DESC)
  WHERE coalesce(as_of, observed_at, '') IS NOT NULL;

CREATE TABLE position_parsers (
  parser_name TEXT NOT NULL PRIMARY KEY
) STRICT, WITHOUT ROWID;

CREATE TRIGGER position_observations_register_parser AFTER INSERT ON position_observations
BEGIN
  INSERT INTO position_parsers(parser_name)
  SELECT p.parser_name FROM parse_runs p
  WHERE p.id=NEW.parse_run_id
    AND NOT EXISTS (SELECT 1 FROM position_parsers registered
                    WHERE registered.parser_name=p.parser_name);
END;

INSERT OR IGNORE INTO position_parsers(parser_name)
SELECT DISTINCT p.parser_name
FROM position_observations o JOIN parse_runs p ON p.id=o.parse_run_id;
