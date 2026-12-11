-- The purchase lane's pending-link rule `card-purchase-pending-link-v1`
-- (ADR 0002, amendment 2026-12-11; docs/economic-events.md, "Pending-to-posted
-- links"). Three additions, none of which changes a stored row.
--
-- 1. When the last complete recognition pass started. The rule links a retired
--    pending event only once a pass that started after its retirement has
--    read every current row, so a pending row the provider still shows under
--    a new key has been recognised first. `cycle_started_at` is set by the
--    tick that starts a pass at the first row and cleared by a tick whose
--    recognition batch failed; the tick that ends the pass copies it to
--    `completed_cycle_started_at`. Both are ISO instants of the tick's clock.
ALTER TABLE card_purchase_scan_cursor ADD COLUMN cycle_started_at TEXT;
ALTER TABLE card_purchase_scan_cursor ADD COLUMN completed_cycle_started_at TEXT;

-- 2. The live events of one card account on one usage date, by an index, so
--    the rule's uniqueness read and its in-batch guard read that day's
--    recognitions and no other. The expression is written exactly as the
--    statements write it (`json_extract(facts_json,'$.usageDate')`).
CREATE INDEX card_purchase_recognitions_usage_day
 ON card_purchase_recognitions(account_id, json_extract(facts_json,'$.usageDate'));

-- 3. Every non-rule decision about a pending-to-posted link, keyed by the two
--    provider rows it is about rather than by the captures it names. A
--    proposal and its triple name a row as `transaction:<observation id>`, and
--    every capture of a row is a new observation, so the merge guard's
--    observation walk (`REVIEWED_PAIR_SQL`) missed a review of a capture no
--    event ever cited (the reconciliation lane's old stage B proposals) and a
--    rejection recorded only on `proposal:` (`decideProposal`). A row here is
--    `json_array(source_account, external_id)` of each end, the last two
--    elements of the row's recognition key, so the guard finds a review of
--    any capture of the same two rows. Matching on these two elements alone
--    can only find more reviews than the full key would, never fewer.
--    Written only by the triggers below and the backfill; append-only, with a
--    replacement guard and no rowid (0106's REPLACE-by-rowid hole cannot open).
CREATE TABLE pending_posted_reviewed_rows (
 decision_revision_id TEXT NOT NULL REFERENCES decision_revisions(id),
 pending_row TEXT NOT NULL CHECK(json_valid(pending_row) AND json_type(pending_row)='array' AND json_array_length(pending_row)=2),
 posted_row TEXT NOT NULL CHECK(json_valid(posted_row) AND json_type(posted_row)='array' AND json_array_length(posted_row)=2),
 PRIMARY KEY(decision_revision_id,pending_row,posted_row)
) STRICT, WITHOUT ROWID;
CREATE INDEX pending_posted_reviewed_rows_pair ON pending_posted_reviewed_rows(pending_row,posted_row);
CREATE TRIGGER pending_posted_reviewed_rows_no_update BEFORE UPDATE ON pending_posted_reviewed_rows BEGIN SELECT RAISE(ABORT,'pending posted reviewed rows are append-only'); END;
CREATE TRIGGER pending_posted_reviewed_rows_no_delete BEFORE DELETE ON pending_posted_reviewed_rows BEGIN SELECT RAISE(ABORT,'pending posted reviewed rows are append-only'); END;
CREATE TRIGGER pending_posted_reviewed_rows_no_replace BEFORE INSERT ON pending_posted_reviewed_rows
WHEN EXISTS(SELECT 1 FROM pending_posted_reviewed_rows WHERE decision_revision_id=NEW.decision_revision_id
 AND pending_row=NEW.pending_row AND posted_row=NEW.posted_row)
BEGIN SELECT RAISE(ABORT,'pending posted reviewed row replacement is forbidden'); END;

-- A triple row a person or an MCP client decided: an acceptance, a rejection
-- or a withdrawal (`proposed` rows are proposals, not decisions).
CREATE TRIGGER pending_posted_reviewed_rows_relation AFTER INSERT ON entity_relations
WHEN NEW.kind='pending_to_posted' AND NEW.status<>'proposed'
 AND EXISTS(SELECT 1 FROM decision_revisions d WHERE d.id=NEW.decision_revision_id AND d.method<>'rule')
BEGIN
 INSERT INTO pending_posted_reviewed_rows(decision_revision_id,pending_row,posted_row)
 SELECT DISTINCT NEW.decision_revision_id,json_array(f.source_account,f.external_id),json_array(t.source_account,t.external_id)
 FROM transaction_observations f, transaction_observations t
 WHERE NEW.from_ref GLOB 'transaction:[0-9]*' AND NEW.to_ref GLOB 'transaction:[0-9]*'
  AND f.id=CAST(substr(NEW.from_ref,13) AS INTEGER) AND t.id=CAST(substr(NEW.to_ref,13) AS INTEGER)
  AND f.external_id IS NOT NULL AND t.external_id IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM pending_posted_reviewed_rows x WHERE x.decision_revision_id=NEW.decision_revision_id
   AND x.pending_row=json_array(f.source_account,f.external_id) AND x.posted_row=json_array(t.source_account,t.external_id));
END;

-- A proposal a person or an MCP client resolved, whether or not a triple row
-- was written with it (`decideProposal` writes none for a rejection).
CREATE TRIGGER pending_posted_reviewed_rows_proposal AFTER UPDATE OF status ON reconciliation_proposals
WHEN NEW.kind='pending_to_posted' AND NEW.status<>'proposed' AND NEW.decision_revision_id IS NOT NULL
 AND EXISTS(SELECT 1 FROM decision_revisions d WHERE d.id=NEW.decision_revision_id AND d.method<>'rule')
BEGIN
 INSERT INTO pending_posted_reviewed_rows(decision_revision_id,pending_row,posted_row)
 SELECT DISTINCT NEW.decision_revision_id,json_array(f.source_account,f.external_id),json_array(t.source_account,t.external_id)
 FROM transaction_observations f, transaction_observations t
 WHERE json_extract(NEW.target_refs_json,'$[0].id') GLOB 'transaction:[0-9]*'
  AND json_extract(NEW.target_refs_json,'$[1].id') GLOB 'transaction:[0-9]*'
  AND f.id=CAST(substr(json_extract(NEW.target_refs_json,'$[0].id'),13) AS INTEGER)
  AND t.id=CAST(substr(json_extract(NEW.target_refs_json,'$[1].id'),13) AS INTEGER)
  AND f.external_id IS NOT NULL AND t.external_id IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM pending_posted_reviewed_rows x WHERE x.decision_revision_id=NEW.decision_revision_id
   AND x.pending_row=json_array(f.source_account,f.external_id) AND x.posted_row=json_array(t.source_account,t.external_id));
END;

-- The decisions recorded before this migration, both ways.
INSERT INTO pending_posted_reviewed_rows(decision_revision_id,pending_row,posted_row)
SELECT DISTINCT r.decision_revision_id,json_array(f.source_account,f.external_id),json_array(t.source_account,t.external_id)
FROM entity_relations r
JOIN decision_revisions d ON d.id=r.decision_revision_id AND d.method<>'rule'
JOIN transaction_observations f ON f.id=CAST(substr(r.from_ref,13) AS INTEGER)
JOIN transaction_observations t ON t.id=CAST(substr(r.to_ref,13) AS INTEGER)
WHERE r.kind='pending_to_posted' AND r.status<>'proposed'
 AND r.from_ref GLOB 'transaction:[0-9]*' AND r.to_ref GLOB 'transaction:[0-9]*'
 AND f.external_id IS NOT NULL AND t.external_id IS NOT NULL;
INSERT INTO pending_posted_reviewed_rows(decision_revision_id,pending_row,posted_row)
SELECT DISTINCT p.decision_revision_id,json_array(f.source_account,f.external_id),json_array(t.source_account,t.external_id)
FROM reconciliation_proposals p
JOIN decision_revisions d ON d.id=p.decision_revision_id AND d.method<>'rule'
JOIN transaction_observations f ON f.id=CAST(substr(json_extract(p.target_refs_json,'$[0].id'),13) AS INTEGER)
JOIN transaction_observations t ON t.id=CAST(substr(json_extract(p.target_refs_json,'$[1].id'),13) AS INTEGER)
WHERE p.kind='pending_to_posted' AND p.status<>'proposed'
 AND json_extract(p.target_refs_json,'$[0].id') GLOB 'transaction:[0-9]*'
 AND json_extract(p.target_refs_json,'$[1].id') GLOB 'transaction:[0-9]*'
 AND f.external_id IS NOT NULL AND t.external_id IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM pending_posted_reviewed_rows x WHERE x.decision_revision_id=p.decision_revision_id
  AND x.pending_row=json_array(f.source_account,f.external_id) AND x.posted_row=json_array(t.source_account,t.external_id));
