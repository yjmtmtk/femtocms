-- Schema 4 (femtocms 0.8.0): expiring entries and the collection page URL. A schema 3 database (0.6.x, 0.7.x) gets only
-- this file: D1 has 0001_init.sql recorded as applied.
ALTER TABLE entries ADD COLUMN unpublish_at TEXT;
ALTER TABLE entry_revisions ADD COLUMN unpublish_at TEXT;
ALTER TABLE collections ADD COLUMN href TEXT;
UPDATE settings SET value = '4' WHERE key = 'schema_version';
