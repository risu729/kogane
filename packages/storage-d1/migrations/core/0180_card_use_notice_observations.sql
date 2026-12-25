-- "The card issuer mailed that this card was used." The seventh observation
-- table, one row per notice mail that Fumi hands over a copy of (ADR 0158).
--
-- A row is not a transaction. The card's own statement lists the same use days
-- later, and only that row is ever counted: no balance, purchase, settlement,
-- identity or release-comparison path reads this table (INV06).
INSERT INTO sources (id, provider, display_name)
VALUES ('card-use-notice', 'Card issuers', 'Card-use notice mails');

CREATE TABLE card_use_notice_observations (
  id               INTEGER PRIMARY KEY,
  parse_run_id     INTEGER NOT NULL REFERENCES parse_runs(id),
  -- SHA-256 of the original mail, which Fumi keeps. Two rows with one ref are
  -- one mail (offered twice, or read by two parser versions).
  mail_ref         TEXT NOT NULL CHECK(length(mail_ref) = 64 AND mail_ref NOT GLOB '*[^0-9a-f]*'),
  -- The source whose statement lists the use, never this table's own source.
  issuer_source_id TEXT NOT NULL REFERENCES sources(id) CHECK(issuer_source_id IN ('vpass','myjcb')),
  notice_kind      TEXT NOT NULL CHECK(notice_kind IN ('purchase','cancellation','return')),
  card_name        TEXT NOT NULL CHECK(card_name <> ''),
  -- The day and minute the mail prints; a cancellation prints its own time.
  usage_date       TEXT NOT NULL CHECK(usage_date IS date(usage_date)),
  used_at          TEXT NOT NULL CHECK(used_at IS strftime('%Y-%m-%dT%H:%M:%fZ', used_at)),
  -- Exact decimal text as the mail signs it.
  amount_text      TEXT NOT NULL CHECK(amount_text <> ''
                     AND (notice_kind <> 'purchase' OR amount_text NOT LIKE '-%')),
  amount_scale     INTEGER NOT NULL CHECK(amount_scale BETWEEN 0 AND 8),
  currency         TEXT NOT NULL CHECK(length(currency) = 3 AND currency NOT GLOB '*[^A-Z]*'),
  merchant         TEXT CHECK(merchant <> ''),
  delivered_to     TEXT NOT NULL CHECK(delivered_to <> ''),
  -- When Fumi received the mail.
  observed_at      TEXT NOT NULL CHECK(observed_at IS strftime('%Y-%m-%dT%H:%M:%fZ', observed_at)),
  raw_locator      TEXT NOT NULL,
  UNIQUE(parse_run_id, raw_locator)
) STRICT;

CREATE TRIGGER card_use_notice_observations_no_update BEFORE UPDATE ON card_use_notice_observations BEGIN SELECT RAISE(ABORT,'card_use_notice_observations is append-only'); END;
CREATE TRIGGER card_use_notice_observations_no_delete BEFORE DELETE ON card_use_notice_observations BEGIN SELECT RAISE(ABORT,'card_use_notice_observations is append-only'); END;

-- SQLite's REPLACE deletes a colliding row without firing DELETE triggers, so a
-- replacing insert is refused on every key a row can collide on (0105, 0113).
CREATE TRIGGER card_use_notice_observations_no_replace BEFORE INSERT ON card_use_notice_observations
WHEN EXISTS(SELECT 1 FROM card_use_notice_observations
  WHERE id=NEW.id OR (parse_run_id=NEW.parse_run_id AND raw_locator=NEW.raw_locator))
BEGIN SELECT RAISE(ABORT,'card_use_notice_observations replacement is forbidden'); END;
