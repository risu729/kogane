-- ADR 0133 amendment of 2026-12-07: a confirmed SMBC review may also pin the
-- foreign ordinary (AUD) deposit, and records the AUD balance capture it
-- compared.
--
-- 0114's CHECK keeps `branch_artifact_id` for SBI Shinsei alone and SQLite
-- cannot change a CHECK in place, so the AUD capture gets a column of its own.
-- ADD COLUMN keeps every row id (the views offer v2 ids negated, and rule
-- decisions cite reviews by connection, producer and revision).
--
-- The AUD capture's eligibility is the parse gate's own predicate
-- (`unitScopedEligibilitySql`, packages/parsers/src/snapshot-query.ts), as for
-- identity in 0118: `foreign-ordinary-aud-balance` is a `unit`-scoped dataset,
-- and the run that carries it is partial whenever the AUD history unit fails,
-- so the whole-run rule would never admit it. The yen capture and the
-- MoneyForward detail keep 0114's whole-run rule.
ALTER TABLE account_connection_reviews_v2 ADD COLUMN foreign_artifact_id INTEGER REFERENCES fetch_artifacts(id);
CREATE TRIGGER account_connection_v2_foreign_evidence BEFORE INSERT ON account_connection_reviews_v2
WHEN NEW.foreign_artifact_id IS NOT NULL AND (NEW.status<>'confirmed' OR NEW.related_source_id<>'smbc-bank'
 OR NOT EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id
  WHERE a.id=NEW.foreign_artifact_id AND a.source_id='smbc-bank' AND a.dataset='foreign-ordinary-aud-balance'
  AND r.tool=NEW.direct_producer_id
  AND (r.status='success' AND r.failure_count=0 OR (EXISTS(SELECT 1 FROM dataset_snapshot_policies unit_policy
   WHERE unit_policy.source_id=a.source_id AND unit_policy.dataset=a.dataset AND unit_policy.unit_scope='unit')
   AND EXISTS(SELECT 1 FROM observation_fetch_artifact_units artifact_unit
   WHERE artifact_unit.fetch_artifact_id=a.id AND artifact_unit.unit_status='success')))))
BEGIN SELECT RAISE(ABORT,'connection_evidence_invalid'); END;
-- 0114's views with the new column last (0023 rows have none), and the
-- current view's eligibility recheck extended to it with the same predicate.
DROP VIEW current_account_connection_reviews;
DROP VIEW account_connection_review_rows;
CREATE VIEW account_connection_review_rows AS
 SELECT id,producer_id,connection_key,revision,label,status,related_source_id,direct_producer_id,
  reason,verifier_version,detail_artifact_id,direct_artifact_id,branch_artifact_id,
  direct_reference_ids_json,created_at,NULL AS foreign_artifact_id FROM account_connection_reviews
 UNION ALL
 SELECT -id,producer_id,connection_key,revision,label,status,related_source_id,direct_producer_id,
  reason,verifier_version,detail_artifact_id,direct_artifact_id,branch_artifact_id,
  direct_reference_ids_json,created_at,foreign_artifact_id FROM account_connection_reviews_v2;
CREATE VIEW current_account_connection_reviews AS SELECT c.*,
 CASE WHEN EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=c.detail_artifact_id AND r.status='success' AND r.failure_count=0)
 AND (c.status='unresolved' OR (
 EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=c.direct_artifact_id AND r.status='success' AND r.failure_count=0)
 AND (c.branch_artifact_id IS NULL OR EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=c.branch_artifact_id AND r.status='success' AND r.failure_count=0))
 AND (c.foreign_artifact_id IS NULL OR EXISTS(SELECT 1 FROM observation_fetch_artifacts a JOIN observation_fetch_runs r ON r.id=a.fetch_run_id WHERE a.id=c.foreign_artifact_id
  AND (r.status='success' AND r.failure_count=0 OR (EXISTS(SELECT 1 FROM dataset_snapshot_policies unit_policy
   WHERE unit_policy.source_id=a.source_id AND unit_policy.dataset=a.dataset AND unit_policy.unit_scope='unit')
   AND EXISTS(SELECT 1 FROM observation_fetch_artifact_units artifact_unit
   WHERE artifact_unit.fetch_artifact_id=a.id AND artifact_unit.unit_status='success'))))))) THEN 1 ELSE 0 END AS evidence_eligible
 FROM account_connection_review_rows c
 -- Each table's own (producer, key, revision) index; a correlated read of the
 -- union would scan both tables per row.
 WHERE NOT EXISTS(SELECT 1 FROM account_connection_reviews n WHERE n.producer_id=c.producer_id AND n.connection_key=c.connection_key AND n.revision>c.revision)
 AND NOT EXISTS(SELECT 1 FROM account_connection_reviews_v2 n WHERE n.producer_id=c.producer_id AND n.connection_key=c.connection_key AND n.revision>c.revision);
