-- Publishes the parse results the release-candidate lane left unpublished
-- (ADR 0162), before the code that wrote and skipped them goes.
--
-- A candidate is a successful, current run the publication pointer does not
-- name. From here on the ordinary lanes know nothing of candidates, so each key
-- (artifact, parser) that has one gets the state the publish batch would have
-- left (packages/storage-d1/src/atomic/publication.ts): the run with the highest
-- version is published, and every other current run of the key is superseded by
-- it, whichever was stored first. Every statement selects by the state the one
-- before it left, so a store without candidates changes nothing.
--
-- The rows of `parse_run_candidates` stay, marked `adopted`: the previous
-- Worker, still running until the deploy that follows this migration, reads
-- them. A result it still stores unpublished is settled the same way by the
-- later migration that drops the table.

UPDATE parse_runs SET superseded_by_parse_run_id=(
  SELECT w.id FROM parse_runs w
  WHERE w.fetch_artifact_id=parse_runs.fetch_artifact_id AND w.parser_name=parse_runs.parser_name
   AND w.status='ok' AND w.superseded_by_parse_run_id IS NULL
  ORDER BY json_extract('['||replace(w.parser_version,'.',',')||']','$[0]') DESC,
   json_extract('['||replace(w.parser_version,'.',',')||']','$[1]') DESC,
   json_extract('['||replace(w.parser_version,'.',',')||']','$[2]') DESC LIMIT 1)
WHERE id IN (
  SELECT q.id FROM parse_run_candidates c JOIN parse_runs p ON p.id=c.parse_run_id
  JOIN parse_runs q ON q.fetch_artifact_id=p.fetch_artifact_id AND q.parser_name=p.parser_name
  WHERE c.state<>'adopted' AND q.status='ok' AND q.superseded_by_parse_run_id IS NULL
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
SELECT p.fetch_artifact_id,p.parser_name,
 (SELECT x.parse_run_id FROM published_parse_runs x WHERE x.fetch_artifact_id=p.fetch_artifact_id AND x.parser_name=p.parser_name),
 p.id,'repair','migration:0188','release_candidates_removed',strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM parse_run_candidates c JOIN parse_runs p ON p.id=c.parse_run_id
WHERE c.state<>'adopted' AND p.status='ok' AND p.superseded_by_parse_run_id IS NULL
 AND NOT EXISTS(SELECT 1 FROM published_parse_runs x WHERE x.parse_run_id=p.id);

INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind)
SELECT p.fetch_artifact_id,p.parser_name,p.id,p.parser_version,strftime('%Y-%m-%dT%H:%M:%fZ','now'),'normal'
FROM parse_run_candidates c JOIN parse_runs p ON p.id=c.parse_run_id
WHERE c.state<>'adopted' AND p.status='ok' AND p.superseded_by_parse_run_id IS NULL
 AND NOT EXISTS(SELECT 1 FROM published_parse_runs x WHERE x.parse_run_id=p.id)
ON CONFLICT(fetch_artifact_id,parser_name) DO UPDATE SET
 parse_run_id=excluded.parse_run_id,parser_version=excluded.parser_version,
 published_at=excluded.published_at,publication_kind='normal',release_id=NULL;

UPDATE parse_run_candidates SET state='adopted' WHERE state<>'adopted';
