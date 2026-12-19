-- Schema 13 (femtocms 0.28.0): a private mark on media, set at upload. A private file opens only for a caller who may
-- see it (see media-access.ts); every file that exists now stays public. An upload session carries the mark to its item.
ALTER TABLE media ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media_uploads ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
UPDATE settings SET value = '13' WHERE key = 'schema_version';
