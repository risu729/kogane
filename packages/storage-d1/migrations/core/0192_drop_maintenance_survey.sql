-- The tables of the maintenance re-survey lane (0069), whose code is gone
-- (ADR 0050, amendment of 2026-12-24). The lane never read a page in
-- production, so all four hold no row. Children first, because of the foreign
-- keys; their indexes and triggers go with them.
DROP TABLE maintenance_survey_cursors;
DROP TABLE maintenance_survey_decisions;
DROP TABLE maintenance_survey_proposals;
DROP TABLE maintenance_survey_fetches;
-- No lane prunes these ticks any more.
DELETE FROM processor_lane_ticks WHERE lane='maintenance_survey';
