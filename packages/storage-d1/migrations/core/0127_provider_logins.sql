-- Provider logins that Kogane's collectors make, and the login notices they
-- explain (ADR 0140). Additive only: no existing table, view, trigger or row is
-- altered, and a Worker that predates this migration never reads or writes
-- what is below.
--
-- A collector writes one `provider_logins` row just before it submits a login
-- to a provider, so the row exists before the provider can send its notice.
-- The Processor's Fumi owner `kogane-login-notice` claims one row for one
-- notice and stores its answer in `login_notice_offers`. Neither table holds
-- mail text, an address, an amount or a credential: sources, closed channel
-- and reason codes, digests, identifiers and timestamps only.
CREATE TABLE provider_logins (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 64),
  -- The collector's source, as in config/alarm-jobs.json (`sbi-securities`).
  source TEXT NOT NULL
    CHECK(length(source) BETWEEN 1 AND 100 AND source NOT GLOB '*[^a-z0-9-]*'),
  -- The collector's own name for the login path (`foreign-kabu-app`).
  channel TEXT NOT NULL
    CHECK(length(channel) BETWEEN 1 AND 64 AND channel NOT GLOB '*[^a-z0-9-]*'),
  -- When the collector was about to submit the login (ISO-8601 UTC).
  attempted_at TEXT NOT NULL CHECK(length(attempted_at) BETWEEN 20 AND 30),
  -- The Fumi operation of the notice this login explains; set once.
  claimed_by TEXT CHECK(claimed_by IS NULL OR length(claimed_by) BETWEEN 1 AND 128)
) STRICT;
CREATE INDEX provider_logins_by_time ON provider_logins(source, attempted_at);
CREATE TRIGGER provider_logins_claim_once BEFORE UPDATE ON provider_logins
WHEN NEW.id IS NOT OLD.id OR NEW.source IS NOT OLD.source OR NEW.channel IS NOT OLD.channel
 OR NEW.attempted_at IS NOT OLD.attempted_at
 OR (OLD.claimed_by IS NOT NULL AND NEW.claimed_by IS NOT OLD.claimed_by)
BEGIN SELECT RAISE(ABORT,'a provider login is written once and claimed once'); END;
CREATE TRIGGER provider_logins_no_delete BEFORE DELETE ON provider_logins
BEGIN SELECT RAISE(ABORT,'provider logins are never deleted'); END;
-- REPLACE would delete a stored row without firing the delete guard
-- (recursive_triggers is off on D1); 0106 explains the rowid case.
CREATE TRIGGER provider_logins_no_replace BEFORE INSERT ON provider_logins
WHEN EXISTS(SELECT 1 FROM provider_logins WHERE rowid=NEW.rowid OR id=NEW.id)
BEGIN SELECT RAISE(ABORT,'provider_logins replacement is forbidden'); END;

CREATE TABLE login_notice_offers (
  operation_id TEXT PRIMARY KEY CHECK(length(operation_id) BETWEEN 1 AND 128),
  request_sha256 TEXT NOT NULL
    CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'),
  -- The provider the notice's sender names, or NULL when none matched.
  source TEXT CHECK(source IS NULL OR (length(source) BETWEEN 1 AND 100
    AND source NOT GLOB '*[^a-z0-9-]*')),
  result TEXT NOT NULL CHECK(result IN ('handled','not_applicable')),
  -- The login instant the notice was matched against (stated or received).
  login_at TEXT CHECK(login_at IS NULL OR length(login_at) BETWEEN 20 AND 30),
  login_id TEXT REFERENCES provider_logins(id),
  reason_code TEXT CHECK(reason_code IS NULL OR (length(reason_code) BETWEEN 1 AND 64
    AND reason_code NOT GLOB '*[^a-z0-9_]*')),
  decided_at TEXT NOT NULL,
  CHECK((result = 'handled') = (login_id IS NOT NULL)),
  CHECK((result = 'handled') = (reason_code IS NULL))
) STRICT;
CREATE UNIQUE INDEX login_notice_offers_one_per_login
  ON login_notice_offers(login_id) WHERE login_id IS NOT NULL;
CREATE TRIGGER login_notice_offers_no_update BEFORE UPDATE ON login_notice_offers
BEGIN SELECT RAISE(ABORT,'login notice offers are append-only'); END;
CREATE TRIGGER login_notice_offers_no_delete BEFORE DELETE ON login_notice_offers
BEGIN SELECT RAISE(ABORT,'login notice offers are append-only'); END;
CREATE TRIGGER login_notice_offers_no_replace BEFORE INSERT ON login_notice_offers
WHEN EXISTS(SELECT 1 FROM login_notice_offers WHERE rowid=NEW.rowid
  OR operation_id=NEW.operation_id OR login_id=NEW.login_id)
BEGIN SELECT RAISE(ABORT,'login_notice_offers replacement is forbidden'); END;
