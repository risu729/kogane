// The parse lanes' job reads (`runLane`, worker.ts). They live outside worker.ts
// because the test harness runs that module as a Worker, whose named exports may
// only be handlers and functions, and the tests read these texts.

/**
 * Whether a job of lane ?1 can still run: attempts left (?2), a deployed
 * parser (?4, a JSON list of name/version) and, for replay work, a running
 * plan. Shared by the ready query, which adds the clock (?3), and the pending
 * count, so the two cannot drift. Paused or cancelled plans stop unclaimed
 * replay jobs only; a claimed lease finishes through the same fenced publish
 * path as every other job.
 */
export const RUNNABLE_JOB_SQL = `j.lane=?1 AND j.attempts<?2
      AND EXISTS(SELECT 1 FROM json_each(?4) r WHERE json_extract(r.value,'$.name')=j.parser_name AND json_extract(r.value,'$.version')=j.parser_version)
      AND (j.replay_plan_id IS NULL OR EXISTS(SELECT 1 FROM observation_replay_plans p WHERE p.id=j.replay_plan_id AND p.status='running'))`;

/**
 * The lane's jobs that can run now. The status list repeats what the two
 * branches of the OR already require: it is what lets SQLite search
 * `observation_jobs_lane_ready` by status, where the OR alone read every job
 * the lane ever finished (ADR 0129, amendment 2026-12-24).
 */
export const READY_JOBS_SQL = `SELECT * FROM observation_parse_jobs j WHERE ${RUNNABLE_JOB_SQL}
      AND j.status IN ('pending','running')
      AND ((status='pending' AND available_at_ms<=?3) OR (status='running' AND lease_until_ms<=?3))
      ORDER BY priority DESC,available_at_ms,fetch_artifact_id LIMIT ?5`;
