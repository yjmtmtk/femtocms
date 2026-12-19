-- Schema 13 (femtocms 0.28.0): a private mark on media, set at upload. A private file opens only for a caller who may
-- see it (see media-access.ts); every file that exists now stays public. An upload session carries the mark to its item.
-- form_upload marks a file a form (a submitter key) uploaded, set at upload and never changed: the orphan sweep owns it.
-- link_seq counts the times the item went to the trash; a signed link signs it, so a restore does not revive old links.
ALTER TABLE media ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN form_upload INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN link_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media_uploads ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
UPDATE settings SET value = '13' WHERE key = 'schema_version';
