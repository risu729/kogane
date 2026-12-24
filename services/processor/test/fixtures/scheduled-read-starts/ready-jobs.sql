-- The parse lanes' ready query (`runLane`, worker.ts) as 565bda62 shipped it, less trailing whitespace, before the change of
-- ADR 0129's amendment of 2026-12-24. Frozen for the differential tests in
-- test/scheduled-read-starts.test.ts: never edit it, never derive it from src/.
SELECT * FROM observation_parse_jobs j WHERE j.lane=?1 AND j.attempts<?2
      AND EXISTS(SELECT 1 FROM json_each(?4) r WHERE json_extract(r.value,'$.name')=j.parser_name AND json_extract(r.value,'$.version')=j.parser_version)
      AND (j.replay_plan_id IS NULL OR EXISTS(SELECT 1 FROM observation_replay_plans p WHERE p.id=j.replay_plan_id AND p.status='running'))
      AND ((status='pending' AND available_at_ms<=?3) OR (status='running' AND lease_until_ms<=?3))
      ORDER BY priority DESC,available_at_ms,fetch_artifact_id LIMIT ?5
