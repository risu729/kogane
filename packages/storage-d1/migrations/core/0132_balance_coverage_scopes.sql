-- Balance projection support (ADR 0129). The freshness group belongs to
-- the artifact, not the claim's scope_key. A window or evidence-only claim
-- can have a different scope key. Keep one derived index entry per visible,
-- published parse with claims, irrespective of parser, time or policy.
CREATE TABLE balance_coverage_scopes (
  fetch_artifact_id INTEGER NOT NULL,
  parser_name TEXT NOT NULL,
  parse_run_id INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  dataset_key TEXT NOT NULL,
  unit_key TEXT NOT NULL,
  PRIMARY KEY(fetch_artifact_id,parser_name)
) STRICT, WITHOUT ROWID;
CREATE INDEX balance_coverage_scopes_newest
  ON balance_coverage_scopes(source_id,dataset_key,unit_key,parse_run_id DESC);

-- Same financial visibility, seal, terminal report and unit as the reader.
-- Publication (0026) proves the parse belongs to this artifact and parser.
CREATE VIEW balance_coverage_scope_inputs AS
SELECT pub.fetch_artifact_id, pub.parser_name, pub.parse_run_id, fa.source_id,
       coalesce(fa.dataset,'') AS dataset_key, coalesce(fa.fetch_unit_key,'') AS unit_key
FROM published_parse_runs pub JOIN observation_fetch_artifacts fa ON fa.id=pub.fetch_artifact_id
WHERE EXISTS (SELECT 1 FROM parse_coverage_claims c WHERE c.parse_run_id=pub.parse_run_id);

-- The only walk of history. All updates below are keyed by a changed
-- publication, parse or run, including changes made by an older Worker.
INSERT INTO balance_coverage_scopes SELECT * FROM balance_coverage_scope_inputs;

CREATE TRIGGER balance_coverage_publish AFTER INSERT ON published_parse_runs
BEGIN
  DELETE FROM balance_coverage_scopes
    WHERE fetch_artifact_id=NEW.fetch_artifact_id AND parser_name=NEW.parser_name;
  INSERT INTO balance_coverage_scopes
    SELECT * FROM balance_coverage_scope_inputs WHERE parse_run_id=NEW.parse_run_id;
END;

CREATE TRIGGER balance_coverage_republish AFTER UPDATE OF parse_run_id ON published_parse_runs
WHEN OLD.parse_run_id<>NEW.parse_run_id
BEGIN
  DELETE FROM balance_coverage_scopes
    WHERE fetch_artifact_id=OLD.fetch_artifact_id AND parser_name=OLD.parser_name;
  INSERT INTO balance_coverage_scopes
    SELECT * FROM balance_coverage_scope_inputs WHERE parse_run_id=NEW.parse_run_id;
END;

-- A claim can follow publication. Additional claims on that parse need
-- no additional entry. Use NOT EXISTS even inside an outer upsert.
CREATE TRIGGER balance_coverage_claim AFTER INSERT ON parse_coverage_claims
BEGIN
  INSERT INTO balance_coverage_scopes
    SELECT i.* FROM balance_coverage_scope_inputs i
    WHERE i.parse_run_id=NEW.parse_run_id
      AND NOT EXISTS (SELECT 1 FROM balance_coverage_scopes s
        WHERE s.fetch_artifact_id=i.fetch_artifact_id AND s.parser_name=i.parser_name);
END;

-- Normally the run seals first. A publication already present at the
-- seal enters the same view now. Sealed runs and exclusions are immutable.
CREATE TRIGGER balance_coverage_seal AFTER INSERT ON fetch_run_seals
BEGIN
  INSERT INTO balance_coverage_scopes
    SELECT i.* FROM fetch_artifacts a CROSS JOIN balance_coverage_scope_inputs i
      ON i.fetch_artifact_id=a.id
    WHERE a.fetch_run_id=NEW.fetch_run_id
      AND NOT EXISTS (SELECT 1 FROM balance_coverage_scopes s
        WHERE s.fetch_artifact_id=i.fetch_artifact_id AND s.parser_name=i.parser_name);
END;

CREATE TRIGGER balance_coverage_exclude AFTER INSERT ON fetch_run_annotations
WHEN NEW.annotation_kind='exclude_from_financial_views'
BEGIN
  DELETE FROM balance_coverage_scopes
    WHERE fetch_artifact_id IN (SELECT id FROM fetch_artifacts WHERE fetch_run_id=NEW.fetch_run_id);
END;
