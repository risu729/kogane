-- The event kind `trade` (ADR 0157): a security bought or sold, as one adopted
-- event. Vocabulary only: this migration writes no event, and a claim of the
-- book `security-quantity` stays refused (0070) until its writer lands.
--
-- `trade` has two states: `executed` (the provider lists the execution) and
-- `unknown` (as in every family). No provider row states a cancelled or a
-- settled execution, so neither is a state.
--
-- A CHECK cannot be changed in place, so economic_event_revisions is rebuilt.
-- Views and triggers of other migrations read it and five tables reference it.
-- It is dropped and created again under its own name, inside
-- the migration's transaction, with the foreign keys checked at the end:
--   * no ALTER TABLE ... RENAME happens, so SQLite re-checks no trigger or view
--     and none of the 0070 objects of ADR 0054, "Rebuilding a table 0070
--     reads", has to be dropped. The table's own indexes and triggers go with it
--     (a drop fires no trigger) and are created again below;
--   * both copies take every row, without a filter. As a second guard, the drop
--     leaves every child row without its parent, so the commit fails if a row
--     that a child references did not come back.
-- defer_foreign_keys lasts until this transaction ends:
-- https://developers.cloudflare.com/d1/sql-api/foreign-keys/#defer-foreign-key-constraints
-- The rowids are kept. The table is created and its rows copied before its
-- triggers exist, as the provenance guard refuses a superseded row.

PRAGMA defer_foreign_keys = ON;
CREATE TABLE economic_event_revisions_copy AS SELECT rowid AS copied_rowid,event_id,revision,kind,state,unknown_reason,effective_time_json,basis,evidence_support_json,decision_revision_id,superseded_by,created_at FROM economic_event_revisions;
DROP TABLE economic_event_revisions;

CREATE TABLE economic_event_revisions (
 event_id TEXT NOT NULL CHECK(length(event_id) BETWEEN 1 AND 256),
 revision INTEGER NOT NULL CHECK(revision>0),
 kind TEXT NOT NULL CHECK(kind IN ('purchase','charge','refund','transfer','card_settlement','fee','platform_payout','trade','unknown')),
 state TEXT NOT NULL CHECK(state IN ('proposed','authorized','captured','canceled','observed','issued','revised','requested','debited','in-transit','credited','returned','confirmed','executed','unknown')),
 unknown_reason TEXT CHECK(unknown_reason IS NULL OR unknown_reason IN ('provider_status_absent','provider_status_unmapped','conflicting_evidence','evidence_out_of_scope','kind_undecided')),
 effective_time_json TEXT NOT NULL CHECK(json_valid(effective_time_json) AND json_type(effective_time_json)='object'),
 basis TEXT NOT NULL CHECK(basis IN ('cash-movement','purchase-recognition','obligation-change','trade-date','settlement-date','unknown')),
 evidence_support_json TEXT NOT NULL CHECK(json_valid(evidence_support_json) AND json_type(evidence_support_json)='array' AND json_array_length(evidence_support_json)>0),
 decision_revision_id TEXT NOT NULL REFERENCES decision_revisions(id),
 superseded_by TEXT CHECK(superseded_by IS NULL OR length(superseded_by) BETWEEN 3 AND 512),
 created_at TEXT NOT NULL,
 PRIMARY KEY(event_id,revision),
 CHECK((state='unknown') = (unknown_reason IS NOT NULL)),
 CHECK(CASE kind
  WHEN 'purchase' THEN state IN ('proposed','authorized','captured','canceled','unknown')
  WHEN 'refund' THEN state IN ('proposed','authorized','captured','canceled','unknown')
  WHEN 'charge' THEN state IN ('observed','issued','revised','canceled','unknown')
  WHEN 'transfer' THEN state IN ('requested','debited','in-transit','credited','returned','unknown')
  WHEN 'card_settlement' THEN state IN ('requested','debited','credited','returned','unknown')
  WHEN 'platform_payout' THEN state IN ('requested','debited','in-transit','credited','returned','unknown')
  WHEN 'trade' THEN state IN ('executed','unknown')
  WHEN 'fee' THEN state IN ('proposed','confirmed','canceled','unknown')
  ELSE state='unknown' END)
) STRICT;
INSERT INTO economic_event_revisions(rowid,event_id,revision,kind,state,unknown_reason,effective_time_json,basis,evidence_support_json,decision_revision_id,superseded_by,created_at)
 SELECT copied_rowid,event_id,revision,kind,state,unknown_reason,effective_time_json,basis,evidence_support_json,decision_revision_id,superseded_by,created_at FROM economic_event_revisions_copy ORDER BY copied_rowid;
DROP TABLE economic_event_revisions_copy;

-- The indexes and triggers of 0032, 0064, 0070 and 0106, unchanged.
CREATE INDEX economic_event_revisions_current ON economic_event_revisions(event_id,revision) WHERE superseded_by IS NULL;
CREATE INDEX economic_event_revisions_kind ON economic_event_revisions(kind,state);
CREATE INDEX economic_event_revisions_decision ON economic_event_revisions(decision_revision_id);
CREATE TRIGGER economic_event_revisions_no_delete BEFORE DELETE ON economic_event_revisions BEGIN SELECT RAISE(ABORT,'economic event revisions are append-only'); END;
CREATE TRIGGER economic_event_revisions_no_replace BEFORE INSERT ON economic_event_revisions
WHEN EXISTS(SELECT 1 FROM economic_event_revisions WHERE event_id=NEW.event_id AND revision=NEW.revision)
BEGIN SELECT RAISE(ABORT,'economic event revision replacement is forbidden'); END;
CREATE TRIGGER economic_event_revisions_provenance BEFORE INSERT ON economic_event_revisions
WHEN NEW.superseded_by IS NOT NULL
 OR NOT EXISTS(SELECT 1 FROM decision_revisions d WHERE d.id=NEW.decision_revision_id
  AND d.subject_kind='relation' AND d.subject_ref='event:'||NEW.event_id)
BEGIN SELECT RAISE(ABORT,'event_decision_missing'); END;
-- The one permitted update: point a live revision at the revision that
-- replaced it. The replacement must already exist and must not be this row.
CREATE TRIGGER economic_event_revisions_supersede_only BEFORE UPDATE ON economic_event_revisions
WHEN OLD.superseded_by IS NOT NULL OR NEW.superseded_by IS NULL
 OR NEW.event_id<>OLD.event_id OR NEW.revision<>OLD.revision OR NEW.kind<>OLD.kind
 OR NEW.state<>OLD.state OR NEW.unknown_reason IS NOT OLD.unknown_reason
 OR NEW.effective_time_json<>OLD.effective_time_json OR NEW.basis<>OLD.basis
 OR NEW.evidence_support_json<>OLD.evidence_support_json
 OR NEW.decision_revision_id<>OLD.decision_revision_id OR NEW.created_at<>OLD.created_at
 OR NEW.superseded_by=OLD.event_id||'@'||OLD.revision
 OR NOT EXISTS(SELECT 1 FROM economic_event_revisions r WHERE r.event_id||'@'||r.revision=NEW.superseded_by)
BEGIN SELECT RAISE(ABORT,'event_supersession_invalid'); END;
CREATE TRIGGER purchase_retirement_economic_event_revisions_insert AFTER INSERT ON economic_event_revisions
BEGIN
 UPDATE card_purchase_retirement_check SET revision=revision+1
 WHERE singleton=1 AND (clean_revision=revision OR checking_revision=revision);
END;
CREATE TRIGGER purchase_retirement_economic_event_revisions_update AFTER UPDATE ON economic_event_revisions
BEGIN
 UPDATE card_purchase_retirement_check SET revision=revision+1
 WHERE singleton=1 AND (clean_revision=revision OR checking_revision=revision);
END;
CREATE TRIGGER purchase_retirement_economic_event_revisions_delete AFTER DELETE ON economic_event_revisions
BEGIN
 UPDATE card_purchase_retirement_check SET revision=revision+1
 WHERE singleton=1 AND (clean_revision=revision OR checking_revision=revision);
END;
CREATE INDEX economic_event_revisions_superseded_by ON economic_event_revisions(superseded_by)
 WHERE superseded_by IS NOT NULL;
CREATE TRIGGER economic_event_revisions_no_replace_rowid BEFORE INSERT ON economic_event_revisions
WHEN EXISTS(SELECT 1 FROM economic_event_revisions WHERE rowid=NEW.rowid)
BEGIN SELECT RAISE(ABORT,'economic_event_revisions replacement is forbidden'); END;
