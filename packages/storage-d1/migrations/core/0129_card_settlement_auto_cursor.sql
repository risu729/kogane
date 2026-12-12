-- ADR 0139, rule amendment (2026-12-12): where the acceptance rule
-- rule:card-settlement-auto-v1 has read up to.
--
-- The rule assesses only the card statements something touched since its last
-- run: a new candidate, a decision on one, new debit-account evidence of one
-- (each found by a rowid range, then by the statement and bank key indexes),
-- and every statement of the settings' cards when a setting or a connection
-- review changed. Each column is the highest rowid of its table the rule has
-- read: card_settlement_candidates, card_settlement_decisions,
-- card_settlement_debit_account_evidence, card_debit_account_settings and the
-- two connection review tables.
--
-- Operational state outside the source-revision ledger, like
-- card_settlement_scan_cursor (0044): where the rule is, not what a reader
-- sees. The rule's decisions move the revision through their own rows.
CREATE TABLE card_settlement_auto_cursor (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 candidates INTEGER NOT NULL CHECK(candidates>=0),
 decisions INTEGER NOT NULL CHECK(decisions>=0),
 evidence INTEGER NOT NULL CHECK(evidence>=0),
 settings INTEGER NOT NULL CHECK(settings>=0),
 reviews INTEGER NOT NULL CHECK(reviews>=0),
 reviews_v2 INTEGER NOT NULL CHECK(reviews_v2>=0)
) STRICT;
INSERT INTO card_settlement_auto_cursor VALUES(1,0,0,0,0,0,0);
