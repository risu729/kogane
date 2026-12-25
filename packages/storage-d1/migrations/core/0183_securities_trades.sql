-- ADR 0157 (issue #550): rule rule:securities-trade-auto-v1 records SBI
-- Securities' executions as `trade` events (0180).
--
-- 1. economic_claims_book_supported (0070) refused every claim of the book
--    security-quantity until the book had a writer. It has one now, and only
--    for trades: a claim of any other kind of event stays refused.
DROP TRIGGER economic_claims_book_supported;
CREATE TRIGGER economic_claims_book_supported BEFORE INSERT ON economic_claims
WHEN NEW.book='security-quantity' AND NOT EXISTS(SELECT 1 FROM economic_event_revisions r
  WHERE r.event_id=NEW.event_id AND r.revision=NEW.revision AND r.kind='trade')
BEGIN SELECT RAISE(ABORT,'economic_claim_book_unsupported'); END;

-- 2. Where the rule has read up to: the highest rowids of identity_run_seals,
--    account_mappings and instrument_mappings, the highest publication id and
--    the highest identity epoch it has judged by. New seals and publications
--    matter only when one is of an execution listing; a new mapping or epoch
--    makes the rule judge again. reads names what the
--    Worker that wrote the marks looks for, as in own_transfer_auto_cursor
--    (0164). Operational state outside the source-revision ledger.
CREATE TABLE securities_trade_cursor (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 seals INTEGER NOT NULL CHECK(seals>=0),
 publications INTEGER NOT NULL CHECK(publications>=0),
 accounts INTEGER NOT NULL CHECK(accounts>=0),
 instruments INTEGER NOT NULL CHECK(instruments>=0),
 epoch INTEGER NOT NULL CHECK(epoch>=0),
 reads TEXT NOT NULL
) STRICT;
INSERT INTO securities_trade_cursor VALUES(1,0,0,0,0,0,'');
