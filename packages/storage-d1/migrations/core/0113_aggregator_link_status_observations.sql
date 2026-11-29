-- "The aggregator says: this link is in this state, last fetched then." The
-- sixth observation table, for MoneyForward ME's accounts index read by
-- `moneyforward-link-status` (ADR 0132): per linked institution, its update
-- state (正常, 設定エラー, ...) as a closed code and MoneyForward's last fetch
-- from it. A row is neither a transaction nor a balance: no balance,
-- purchase, settlement, identity or release-comparison path reads it, so
-- nothing is counted twice (INV06) and nothing adopted changes (INV07).
--
-- A row names its account only through its parse run's fetch run: `ordinal`
-- is the position the collector also numbers `account-detail-NN.html` by, so
-- a reader joins it to that run's detail artifact and its unit key, never to
-- another run's (ADR 0132). No provider text, name, number or amount is
-- stored; the page in R2 keeps them.
--
-- Append-only like every observation table (0017): corrections are new parse
-- runs. The processor writes it in the same pending parse run as the other
-- kinds (`fields` in services/processor/src/worker.ts), so a row is visible
-- only once its parse run is published. Additive only: nothing existing is
-- altered.
CREATE TABLE aggregator_link_status_observations (
  id                       INTEGER PRIMARY KEY,
  parse_run_id             INTEGER NOT NULL REFERENCES parse_runs(id),
  ordinal                  INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 64),
  link_state               TEXT NOT NULL CHECK(link_state IN ('ok','error','unrecognized')),
  reason                   TEXT CHECK(
                             (link_state = 'error' AND reason IS NOT NULL AND reason IN (
                               'setting_error_access_expired','setting_error_other','error_other'))
                             OR (link_state <> 'error' AND reason IS NULL)),
  -- A UTC instant in the stored `%Y-%m-%dT%H:%M:%fZ` form. Compared with
  -- strftime, not GLOB: D1 refuses a GLOB pattern this long. NULL when the
  -- page's last-fetch line did not read as a minute (the parse run carries a
  -- `row_unreadable` issue for the row).
  provider_last_fetched_at TEXT CHECK(provider_last_fetched_at IS NULL OR
                             provider_last_fetched_at IS strftime('%Y-%m-%dT%H:%M:%fZ', provider_last_fetched_at)),
  provider_failed_at       TEXT CHECK(provider_failed_at IS NULL OR (
                             link_state = 'error'
                             AND (provider_last_fetched_at IS NULL OR provider_failed_at >= provider_last_fetched_at)
                             AND provider_failed_at IS strftime('%Y-%m-%dT%H:%M:%fZ', provider_failed_at))),
  observed_at              TEXT NOT NULL,
  raw_locator              TEXT NOT NULL,
  UNIQUE(parse_run_id, ordinal)
) STRICT;

CREATE TRIGGER aggregator_link_status_observations_no_update BEFORE UPDATE ON aggregator_link_status_observations BEGIN SELECT RAISE(ABORT,'aggregator_link_status_observations is append-only'); END;
CREATE TRIGGER aggregator_link_status_observations_no_delete BEFORE DELETE ON aggregator_link_status_observations BEGIN SELECT RAISE(ABORT,'aggregator_link_status_observations is append-only'); END;

-- SQLite's REPLACE deletes a colliding row without firing DELETE triggers
-- (recursive_triggers is off on D1), so a replacing insert is refused on every
-- key a row can collide on, as 0105 and 0106 do for the other observation
-- tables.
CREATE TRIGGER aggregator_link_status_observations_no_replace BEFORE INSERT ON aggregator_link_status_observations
WHEN EXISTS(SELECT 1 FROM aggregator_link_status_observations
  WHERE id=NEW.id OR (parse_run_id=NEW.parse_run_id AND ordinal=NEW.ordinal))
BEGIN SELECT RAISE(ABORT,'aggregator_link_status_observations replacement is forbidden'); END;
