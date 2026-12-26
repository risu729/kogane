-- The cookies by which a provider knows a collector's browser again (ADR 0164).
-- Additive only: no existing table, view, trigger or row is altered, and a
-- Worker that predates this migration never reads or writes the table.
--
-- `sealed` is base64 of an AES-GCM IV and ciphertext. Only the collector of
-- `source` holds the key, as a Worker secret. Each run that reaches the
-- member pages replaces the row; nothing else reads it.
CREATE TABLE collector_browser_cookies (
  -- The collector's source, as in config/alarm-jobs.json (`sumishin-sbi-bank`).
  source TEXT PRIMARY KEY
    CHECK(length(source) BETWEEN 1 AND 100 AND source NOT GLOB '*[^a-z0-9-]*'),
  sealed TEXT NOT NULL
    CHECK(length(sealed) BETWEEN 40 AND 200000 AND sealed NOT GLOB '*[^A-Za-z0-9+/=]*'),
  saved_at TEXT NOT NULL CHECK(length(saved_at) BETWEEN 20 AND 30)
) STRICT, WITHOUT ROWID;
