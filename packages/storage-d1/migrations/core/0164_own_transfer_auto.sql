-- ADR 0154 (issue #549): rule rule:own-transfer-auto-v1 adopts a transfer
-- between two of the owner's SBI Shinsei accounts whose two rows name each other.
--
-- 1. own_transfer_proposals_guard (0072) again, with one more closed code:
--    counterpart_stated, "each row names the other's account, and their
--    references follow each other". Nothing else in it changes. No proposal was
--    stored before this migration (the engine had no policy to run under).
DROP TRIGGER own_transfer_proposals_guard;
CREATE TRIGGER own_transfer_proposals_guard BEFORE INSERT ON own_transfer_proposals
WHEN EXISTS(SELECT 1 FROM json_each(NEW.codes_json) c WHERE c.type<>'text' OR c.value NOT IN
  ('both_accounts_self','same_currency','date_within_window','amount_equal','difference_within_policy','counterpart_stated','candidate_not_unique'))
 OR (SELECT count(DISTINCT c.value) FROM json_each(NEW.codes_json) c)<>json_array_length(NEW.codes_json)
 OR (NEW.status='needs_review')<>EXISTS(SELECT 1 FROM json_each(NEW.codes_json) c WHERE c.value='candidate_not_unique')
 OR NEW.identity_epoch IS NOT (SELECT e.identity_epoch FROM economic_identity_epochs e ORDER BY e.ordinal DESC LIMIT 1)
BEGIN SELECT RAISE(ABORT,'own_transfer_proposal_invalid'); END;

-- 2. Where the rule has read up to: the highest identity_run_seals rowid (a
--    run is normally published before its identity is sealed; ADR 0154 states
--    the exception), and the highest rowids of a beneficial_owner relation and
--    of an account mapping. A new relation or mapping makes the rule read every
--    transfer row of the source again; new seals only those parses' rows.
--    reads names what the Worker that wrote the marks looks for: a release that
--    looks for more finds another value here and reads every row once, whichever
--    Worker ran between the migration and its own upload.
--    Operational state outside the source-revision ledger, like
--    card_settlement_auto_cursor (0129).
CREATE TABLE own_transfer_auto_cursor (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 seals INTEGER NOT NULL CHECK(seals>=0),
 owners INTEGER NOT NULL CHECK(owners>=0),
 mappings INTEGER NOT NULL CHECK(mappings>=0),
 reads TEXT NOT NULL
) STRICT;
INSERT INTO own_transfer_auto_cursor VALUES(1,0,0,0,'');
