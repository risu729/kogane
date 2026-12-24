-- Both Recruit ID jobs stay disabled until the first production verification.
INSERT INTO collection_schedules(id,source,kind,enabled,supported,timezone,pattern_json,updated_at,updated_by)
VALUES
('recruit-point','recruit-point','collection',0,1,'Asia/Tokyo','{"kind":"daily","time":"07:50","weekdays":[0,1,2,3,4,5,6]}','2026-12-24T00:00:00.000Z','migration:0162'),
('ponta','ponta','collection',0,1,'Asia/Tokyo','{"kind":"daily","time":"08:05","weekdays":[0,1,2,3,4,5,6]}','2026-12-24T00:00:00.000Z','migration:0162');
INSERT INTO collection_schedule_revisions(schedule_id,revision,enabled,timezone,pattern_json,actor,created_at)
SELECT id,revision,enabled,timezone,pattern_json,updated_by,updated_at FROM collection_schedules WHERE id IN ('recruit-point','ponta');
-- No maintenance provenance is invented; an absent reference remains unknown.
