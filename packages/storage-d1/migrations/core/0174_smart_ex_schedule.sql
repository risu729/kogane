-- Processor-managed alarm stays disabled until first production verification.
-- The usage history of the site is closed from 23:30 to 05:30 JST.
INSERT INTO collection_schedules(id,source,kind,enabled,supported,timezone,pattern_json,updated_at,updated_by)
VALUES('smart-ex','smart-ex','collection',0,1,'Asia/Tokyo','{"kind":"daily","time":"08:00","weekdays":[0,1,2,3,4,5,6]}','2026-12-24T00:00:00.000Z','migration:0164');
INSERT INTO collection_schedule_revisions(schedule_id,revision,enabled,timezone,pattern_json,actor,created_at)
SELECT id,revision,enabled,timezone,pattern_json,updated_by,updated_at FROM collection_schedules WHERE id='smart-ex';
-- No maintenance provenance is invented; an absent reference remains unknown.
