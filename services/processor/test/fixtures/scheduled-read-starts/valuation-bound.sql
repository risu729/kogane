-- The price lane's valuation bound (`upperBoundSql`) exactly as 565bda62 shipped it, before the change of
-- ADR 0129's amendment of 2026-12-24. Frozen for the differential tests in
-- test/scheduled-read-starts.test.ts: never edit it, never derive it from src/.
SELECT min(
 coalesce((SELECT max(id) FROM valuation_observations),0),
 coalesce((SELECT min(o.id)-1 FROM parse_runs p JOIN valuation_observations o ON o.parse_run_id=p.id
   WHERE p.status='pending'),9007199254740991)) AS max_id
