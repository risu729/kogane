-- Official maintenance hosts for the two scheduled sources added after 0065.
-- Without a row, every maintenance edit for the source is `invalid_reference`.
-- PRESTIA Online lists its regular dated windows on this page.
INSERT INTO provider_maintenance_references VALUES('prestia-bank','confirmed','https://www.smbctb.co.jp/maintenance.html','2026-12-24T15:32:00.000Z');
-- Epos announces dated maintenance in its news list and states no regular
-- window, so a regular one is not known. That is not a claim of "never".
INSERT INTO provider_maintenance_references VALUES('epos','not-found','https://www.eposcard.co.jp/articles/archive','2026-12-24T15:32:00.000Z');
