-- Drops the tables of the removed release-candidate mechanism (ADR 0162).
--
-- First it settles what an older Worker may have left after 0188: a successful,
-- current run the publication pointer does not name, whether or not it is
-- listed as a candidate. For each such key (artifact, parser) the highest
-- version is published and supersedes the other current runs, as the publish
-- batch does (packages/storage-d1/src/atomic/publication.ts). A store without
-- one changes nothing there.

UPDATE parse_runs SET superseded_by_parse_run_id=(
  SELECT w.id FROM parse_runs w
  WHERE w.fetch_artifact_id=parse_runs.fetch_artifact_id AND w.parser_name=parse_runs.parser_name
   AND w.status='ok' AND w.superseded_by_parse_run_id IS NULL
  ORDER BY json_extract('['||replace(w.parser_version,'.',',')||']','$[0]') DESC,
   json_extract('['||replace(w.parser_version,'.',',')||']','$[1]') DESC,
   json_extract('['||replace(w.parser_version,'.',',')||']','$[2]') DESC LIMIT 1)
WHERE id IN (
  SELECT q.id FROM publication_gate_mismatches m
  JOIN parse_runs q ON q.fetch_artifact_id=m.fetch_artifact_id AND q.parser_name=m.parser_name
  WHERE m.mismatch='legacy_only' AND q.status='ok' AND q.superseded_by_parse_run_id IS NULL
   AND EXISTS(SELECT 1 FROM parse_runs h
    WHERE h.fetch_artifact_id=q.fetch_artifact_id AND h.parser_name=q.parser_name
     AND h.status='ok' AND h.superseded_by_parse_run_id IS NULL
     AND (json_extract('['||replace(h.parser_version,'.',',')||']','$[0]'),
          json_extract('['||replace(h.parser_version,'.',',')||']','$[1]'),
          json_extract('['||replace(h.parser_version,'.',',')||']','$[2]'))
       > (json_extract('['||replace(q.parser_version,'.',',')||']','$[0]'),
          json_extract('['||replace(q.parser_version,'.',',')||']','$[1]'),
          json_extract('['||replace(q.parser_version,'.',',')||']','$[2]'))));

INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at)
SELECT m.fetch_artifact_id,m.parser_name,
 (SELECT x.parse_run_id FROM published_parse_runs x WHERE x.fetch_artifact_id=m.fetch_artifact_id AND x.parser_name=m.parser_name),
 m.parse_run_id,'repair','migration:0191','release_candidates_removed',strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM publication_gate_mismatches m WHERE m.mismatch='legacy_only';

INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind)
SELECT p.fetch_artifact_id,p.parser_name,p.id,p.parser_version,strftime('%Y-%m-%dT%H:%M:%fZ','now'),'normal'
FROM publication_gate_mismatches m JOIN parse_runs p ON p.id=m.parse_run_id
WHERE m.mismatch='legacy_only'
ON CONFLICT(fetch_artifact_id,parser_name) DO UPDATE SET
 parse_run_id=excluded.parse_run_id,parser_version=excluded.parser_version,
 published_at=excluded.published_at,publication_kind='normal',release_id=NULL;

-- The gaps view excluded candidates and activated runs. Nothing writes either
-- any more, so a gap is any mismatch. The view stays, because the Processor
-- reads it by this name.
DROP VIEW release_candidate_runs;
DROP VIEW publication_gate_gaps;
CREATE VIEW publication_gate_gaps AS
 SELECT fetch_artifact_id,parser_name,parse_run_id,mismatch FROM publication_gate_mismatches;
DROP INDEX publication_events_previous_run;

DROP TABLE parse_run_candidates;
DROP TABLE release_comparisons;
DROP TABLE active_releases;
DROP TABLE release_activation_events;
