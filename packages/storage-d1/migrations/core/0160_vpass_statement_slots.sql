-- ADR 0129, amendment of 2026-12-24 (issue #1491): the Vpass card-months.
--
-- Which statement capture of a card-month is current was decided by reading
-- every published Vpass statement page ever stored. This migration adds what
-- lets that read start from the few captures that can be current:
--
--   vpass_statement_slots                 one row per (source, card unit,
--                                         statement month) that ever had a
--                                         published statement page
--   idx_fetch_artifacts_statement_month   the statement pages of a month,
--                                         newest first
--
-- VPASS_STATEMENT_SNAPSHOT_CTES (packages/read-model/src/sql.ts) walks each
-- slot from its newest page to the first complete capture. A slot only says
-- where to look: the read still decides currentness from the evidence, so a
-- slot whose pages all stopped being eligible finds nothing. The table is not
-- evidence and not a projection input, so it is outside the source-revision
-- ledger (packages/read-model/src/source-revision.ts,
-- REVISION_EXCLUDED_TABLES). Additive only: no existing table, view, trigger
-- or row is altered, and a Worker build that predates this migration never
-- names what it adds.

-- A capture can be current only through a published parse, so a slot is
-- registered when its first page is published, and never removed. A migration
-- that rewrites fetch_units.unit_key (0063 did) must run the backfill below
-- again, or the read never looks at the captures under the new keys.
-- `statement_month` is the month the artifact key names, by the same
-- expression as VPASS_STATEMENT_MONTH in packages/read-model/src/sql.ts:
-- `months/YYYYMM/...` or `cards/card-NNN/months/YYYYMM/...`.
CREATE TABLE vpass_statement_slots (
  source_id TEXT NOT NULL CHECK(length(source_id) BETWEEN 1 AND 200),
  unit_key TEXT NOT NULL CHECK(length(unit_key) BETWEEN 1 AND 500),
  statement_month TEXT NOT NULL CHECK(length(statement_month) BETWEEN 0 AND 6),
  PRIMARY KEY(source_id,unit_key,statement_month)
) STRICT, WITHOUT ROWID;

-- A slot already registered is skipped by NOT EXISTS, not by INSERT OR IGNORE:
-- a trigger's conflict clause gives way to the firing statement's (0108).
CREATE TRIGGER published_parse_runs_register_vpass_statement_slot_insert AFTER INSERT ON published_parse_runs
WHEN NEW.parser_name='vpass-statement-page'
BEGIN
  INSERT INTO vpass_statement_slots(source_id,unit_key,statement_month)
  SELECT slot.* FROM (
    SELECT a.source_id, u.unit_key,
           CASE WHEN substr(a.artifact_key, 1, 7) = 'months/'
                THEN substr(a.artifact_key, 8, 6) ELSE substr(a.artifact_key, 23, 6) END AS statement_month
    FROM fetch_artifacts a JOIN fetch_units u ON u.id=a.fetch_unit_id
    WHERE a.id=NEW.fetch_artifact_id AND a.dataset='statement-page'
  ) slot
  WHERE NOT EXISTS (SELECT 1 FROM vpass_statement_slots registered
                    WHERE registered.source_id=slot.source_id
                      AND registered.unit_key=slot.unit_key
                      AND registered.statement_month=slot.statement_month);
END;
CREATE TRIGGER published_parse_runs_register_vpass_statement_slot_update AFTER UPDATE ON published_parse_runs
WHEN NEW.parser_name='vpass-statement-page'
BEGIN
  INSERT INTO vpass_statement_slots(source_id,unit_key,statement_month)
  SELECT slot.* FROM (
    SELECT a.source_id, u.unit_key,
           CASE WHEN substr(a.artifact_key, 1, 7) = 'months/'
                THEN substr(a.artifact_key, 8, 6) ELSE substr(a.artifact_key, 23, 6) END AS statement_month
    FROM fetch_artifacts a JOIN fetch_units u ON u.id=a.fetch_unit_id
    WHERE a.id=NEW.fetch_artifact_id AND a.dataset='statement-page'
  ) slot
  WHERE NOT EXISTS (SELECT 1 FROM vpass_statement_slots registered
                    WHERE registered.source_id=slot.source_id
                      AND registered.unit_key=slot.unit_key
                      AND registered.statement_month=slot.statement_month);
END;

-- Every card-month that already had a published page.
INSERT INTO vpass_statement_slots(source_id,unit_key,statement_month)
SELECT DISTINCT a.source_id, u.unit_key,
       CASE WHEN substr(a.artifact_key, 1, 7) = 'months/'
            THEN substr(a.artifact_key, 8, 6) ELSE substr(a.artifact_key, 23, 6) END
FROM published_parse_runs published
JOIN fetch_artifacts a ON a.id=published.fetch_artifact_id
JOIN fetch_units u ON u.id=a.fetch_unit_id
WHERE published.parser_name='vpass-statement-page'
  AND coalesce(published.parser_name, published.parse_run_id) IS NOT NULL
  AND a.dataset='statement-page';

-- The walk's order: the time the sealed view shows as `fetched_at`, which sorts
-- as its raw milliseconds do (0108 refuses a time past year 9999). Partial on
-- the coalesce condition, which always holds and which, together with the
-- dataset, only the walk states, so that no other statement's plan moves to
-- this index.
CREATE INDEX idx_fetch_artifacts_statement_month
  ON fetch_artifacts (source_id,
    (CASE WHEN substr(artifact_key, 1, 7) = 'months/'
          THEN substr(artifact_key, 8, 6) ELSE substr(artifact_key, 23, 6) END),
    coalesce(fetched_at_ms, recorded_at_ms) DESC, id DESC)
  WHERE dataset='statement-page' AND coalesce(fetched_at_ms, recorded_at_ms) IS NOT NULL;
