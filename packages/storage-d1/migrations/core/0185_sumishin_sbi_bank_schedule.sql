-- Processor-managed alarm stays disabled until first production verification.
INSERT INTO collection_schedules(id,source,kind,enabled,supported,timezone,pattern_json,updated_at,updated_by)
VALUES('sumishin-sbi-bank','sumishin-sbi-bank','collection',0,1,'Asia/Tokyo','{"kind":"daily","time":"07:40","weekdays":[0,1,2,3,4,5,6]}','2026-12-25T00:00:00.000Z','migration:0185');
INSERT INTO collection_schedule_revisions(schedule_id,revision,enabled,timezone,pattern_json,actor,created_at)
SELECT id,revision,enabled,timezone,pattern_json,updated_by,updated_at FROM collection_schedules WHERE id='sumishin-sbi-bank';
-- No maintenance provenance is invented; an absent reference remains unknown.
