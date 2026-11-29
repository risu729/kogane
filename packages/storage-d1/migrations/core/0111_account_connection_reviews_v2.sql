-- ADR 0132: MoneyForward connection reviews written by the Processor, for
-- every direct source a verifier can compare by account number.
--
-- CORE 0023's table only lets SBI Shinsei be `confirmed` (its CHECK and its
-- evidence trigger name Shinsei's two datasets), and its reviews were written
-- once, from a device, by `services/processor/scripts/review-account-connections.ts`.
-- SQLite cannot change a CHECK in place, and rebuilding the table would have to
-- keep its row ids, which the 0029 backfilled relations name
-- (`rel_legacy_connection_<review row id>_<index>`). So the new reviews go into
-- a side table (no code writes the 0023 table any more), and the current view reads
-- the newest revision of a review chain across both tables. A Worker built
-- before this migration reads the view as before: the view keeps 0023's
-- columns, in 0023's order.
--
-- A v2 review continues the chain of its (producer_id, connection_key): the
-- producer is the chain's, as in 0023, and its revision follows the highest
-- revision of that chain in either table. Its MoneyForward detail evidence is
-- an `account-detail` artifact of the same connection key from any
-- MoneyForward producer's successful run: the importer-era chains are
-- reviewed against the collector's captures of the same identity value
-- (ADR 0077 decision 4 already treats both producers' reviews of one value as
-- one connection).
CREATE TABLE account_connection_reviews_v2 (
 id INTEGER PRIMARY KEY,
 producer_id TEXT NOT NULL REFERENCES producers(id),
 connection_key TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 160),
 status TEXT NOT NULL CHECK(status IN ('confirmed','unresolved')),
 related_source_id TEXT REFERENCES sources(id),
 direct_producer_id TEXT REFERENCES producers(id),
 reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000),
 reason_code TEXT NOT NULL CHECK(reason_code IN (
  'branch-and-number-match','number-match','numbers-differ','direct-evidence-missing',
  'no-direct-number','no-direct-source','mf-number-format-unknown','direct-evidence-unusable')),
 verifier_version TEXT NOT NULL CHECK(verifier_version='mf-connection-proof-v2'),
 detail_artifact_id INTEGER NOT NULL REFERENCES fetch_artifacts(id),
 direct_artifact_id INTEGER REFERENCES fetch_artifacts(id),
 branch_artifact_id INTEGER REFERENCES fetch_artifacts(id),
 direct_reference_ids_json TEXT NOT NULL CHECK(length(direct_reference_ids_json)<=26001 AND json_valid(direct_reference_ids_json) AND json_type(direct_reference_ids_json)='array' AND json_array_length(direct_reference_ids_json)<=100),
 created_at TEXT NOT NULL,
 UNIQUE(producer_id,connection_key,revision),
 CHECK((status='confirmed' AND related_source_id IN ('sbi-shinsei-bank','smbc-bank','prestia')
   AND reason_code IN ('branch-and-number-match','number-match')
   AND direct_producer_id IS NOT NULL AND direct_artifact_id IS NOT NULL
   AND (branch_artifact_id IS NULL)=(related_source_id<>'sbi-shinsei-bank')
   AND json_array_length(direct_reference_ids_json)>0)
 OR (status='unresolved' AND reason_code NOT IN ('branch-and-number-match','number-match')
   AND direct_producer_id IS NULL AND direct_artifact_id IS NULL AND branch_artifact_id IS NULL
   AND direct_reference_ids_json='[]'))
) STRICT;
-- The lane reads a connection key's chains by key.
CREATE INDEX idx_account_connection_reviews_v2_key ON account_connection_reviews_v2(connection_key,producer_id,revision);
CREATE TRIGGER account_connection_v2_revision BEFORE INSERT ON account_connection_reviews_v2
WHEN NEW.revision<>max(
  coalesce((SELECT max(revision) FROM account_connection_reviews WHERE producer_id=NEW.producer_id AND connection_key=NEW.connection_key),0),
  coalesce((SELECT max(revision) FROM account_connection_reviews_v2 WHERE producer_id=NEW.producer_id AND connection_key=NEW.connection_key),0))+1
BEGIN SELECT RAISE(ABORT,'connection_revision_conflict'); END;
CREATE TRIGGER account_connection_v2_evidence BEFORE INSERT ON account_connection_reviews_v2
WHEN json_array_length(NEW.direct_reference_ids_json)<>(SELECT count(DISTINCT value) FROM json_each(NEW.direct_reference_ids_json))
 OR EXISTS(SELECT 1 FROM json_each(NEW.direct_reference_ids_json) WHERE type<>'text' OR length(value) NOT BETWEEN 1 AND 256)
 OR NOT EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=NEW.detail_artifact_id AND a.source_id='moneyforward-me' AND a.dataset='account-detail' AND a.fetch_unit_key=NEW.connection_key AND r.status='success' AND r.failure_count=0)
 OR (NEW.status='confirmed' AND (
 NOT EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=NEW.direct_artifact_id AND a.source_id=NEW.related_source_id
  AND a.dataset=CASE NEW.related_source_id WHEN 'sbi-shinsei-bank' THEN 'top-accounts-balance-and-activity' WHEN 'smbc-bank' THEN 'balance-normalized' ELSE 'prestia-bank-balance-html' END
  AND r.tool=NEW.direct_producer_id AND r.status='success' AND r.failure_count=0)
 OR (NEW.branch_artifact_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id JOIN fetch_artifacts d ON d.id=NEW.direct_artifact_id WHERE a.id=NEW.branch_artifact_id AND a.source_id=NEW.related_source_id AND a.dataset='balance-summary-and-stage' AND a.fetch_run_id=d.fetch_run_id AND r.tool=NEW.direct_producer_id AND r.status='success' AND r.failure_count=0))
 OR EXISTS(SELECT 1 FROM json_each(NEW.direct_reference_ids_json) j LEFT JOIN source_accounts s ON s.id=j.value WHERE j.type<>'text' OR s.id IS NULL OR s.source_id<>NEW.related_source_id OR s.producer_id<>NEW.direct_producer_id)))
BEGIN SELECT RAISE(ABORT,'connection_evidence_invalid'); END;
CREATE TRIGGER account_connection_v2_no_update BEFORE UPDATE ON account_connection_reviews_v2 BEGIN SELECT RAISE(ABORT,'connection reviews are append-only'); END;
CREATE TRIGGER account_connection_v2_no_delete BEFORE DELETE ON account_connection_reviews_v2 BEGIN SELECT RAISE(ABORT,'connection reviews are append-only'); END;
CREATE TRIGGER account_connection_v2_no_replace BEFORE INSERT ON account_connection_reviews_v2
WHEN EXISTS(SELECT 1 FROM account_connection_reviews_v2 WHERE id=NEW.id OR (producer_id=NEW.producer_id AND connection_key=NEW.connection_key AND revision=NEW.revision))
BEGIN SELECT RAISE(ABORT,'connection replacement forbidden'); END;
-- Every revision of every chain, in 0023's columns. A v2 row's id is offered
-- negated, so it never equals a 0023 row id (the legacy relation mapping reads
-- the 0023 table itself, never this view).
CREATE VIEW account_connection_review_rows AS
 SELECT id,producer_id,connection_key,revision,label,status,related_source_id,direct_producer_id,
  reason,verifier_version,detail_artifact_id,direct_artifact_id,branch_artifact_id,
  direct_reference_ids_json,created_at FROM account_connection_reviews
 UNION ALL
 SELECT -id,producer_id,connection_key,revision,label,status,related_source_id,direct_producer_id,
  reason,verifier_version,detail_artifact_id,direct_artifact_id,branch_artifact_id,
  direct_reference_ids_json,created_at FROM account_connection_reviews_v2;
DROP VIEW current_account_connection_reviews;
CREATE VIEW current_account_connection_reviews AS SELECT c.*,
 CASE WHEN EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=c.detail_artifact_id AND r.status='success' AND r.failure_count=0)
 AND (c.status='unresolved' OR (
 EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=c.direct_artifact_id AND r.status='success' AND r.failure_count=0)
 AND (c.branch_artifact_id IS NULL OR EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=c.branch_artifact_id AND r.status='success' AND r.failure_count=0)))) THEN 1 ELSE 0 END AS evidence_eligible
 FROM account_connection_review_rows c
 -- Each table's own (producer, key, revision) index; a correlated read of the
 -- union would scan both tables per row.
 WHERE NOT EXISTS(SELECT 1 FROM account_connection_reviews n WHERE n.producer_id=c.producer_id AND n.connection_key=c.connection_key AND n.revision>c.revision)
 AND NOT EXISTS(SELECT 1 FROM account_connection_reviews_v2 n WHERE n.producer_id=c.producer_id AND n.connection_key=c.connection_key AND n.revision>c.revision);
-- The review lane's gate (ADR 0132): the input it last evaluated. One row,
-- rewritten in place; operational state outside the source-revision ledger.
CREATE TABLE account_connection_review_state (
 id INTEGER PRIMARY KEY CHECK(id=1),
 input_key TEXT NOT NULL CHECK(length(input_key) BETWEEN 1 AND 256),
 evaluated_at TEXT NOT NULL
) STRICT;
