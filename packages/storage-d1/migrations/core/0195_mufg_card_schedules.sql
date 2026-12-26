-- One job for each My Digital Connect login: one run signs in to one account
-- (ADR 0165). `mufg-card` keeps its settings and reads one of them.
INSERT INTO collection_schedules(id,source,kind,enabled,supported,timezone,pattern_json,updated_at,updated_by)
VALUES
('mufg-card-2','mufg-card','collection',0,1,'Asia/Tokyo','{"kind":"daily","time":"07:30","weekdays":[0,1,2,3,4,5,6]}','2026-12-26T00:00:00.000Z','migration:0195'),
('mufg-card-3','mufg-card','collection',0,1,'Asia/Tokyo','{"kind":"daily","time":"06:45","weekdays":[0,1,2,3,4,5,6]}','2026-12-26T00:00:00.000Z','migration:0195');
INSERT INTO collection_schedule_revisions(schedule_id,revision,enabled,timezone,pattern_json,actor,created_at)
SELECT id,revision,enabled,timezone,pattern_json,updated_by,updated_at FROM collection_schedules WHERE id IN ('mufg-card-2','mufg-card-3');
