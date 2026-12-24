-- ADR 0151, amendment 2026-12-24. The reader now takes the mileage detail
-- page; no run ever stored the older projection. Advance the exact pin and
-- keep every operator-selected policy.
UPDATE dataset_snapshot_policies
SET required_parser_version='2.0.0', updated_at_ms=1798070400000
WHERE source_id='jal' AND dataset='miles-balance'
  AND parser_name='jal-mileage-bank-miles-balance' AND policy_id='coverage-v1'
  AND policy_version=1 AND required_parser_version='1.0.0'
  AND replaces_previous_on_complete_empty=0 AND unit_scope='run'
  AND snapshot_selection=1 AND updated_at_ms=1797811200000;
-- Processor-managed alarm stays disabled until first production verification.
INSERT INTO collection_schedules(id,source,kind,enabled,supported,timezone,pattern_json,updated_at,updated_by)
VALUES('jal-mileage-bank','jal-mileage-bank','collection',0,1,'Asia/Tokyo','{"kind":"daily","time":"08:10","weekdays":[0,1,2,3,4,5,6]}','2026-12-24T00:00:00.000Z','migration:0162');
INSERT INTO collection_schedule_revisions(schedule_id,revision,enabled,timezone,pattern_json,actor,created_at)
SELECT id,revision,enabled,timezone,pattern_json,updated_by,updated_at FROM collection_schedules WHERE id='jal-mileage-bank';
-- No maintenance provenance is invented; an absent reference remains unknown.
