-- Schema 13 (femtocms 0.28.0): private files. A private file belongs to one collection that is not public (its name;
-- NULL is a public file, as every file that exists now stays). See media-access.ts for who may open it.
-- form_upload marks a file a form (a submitter key) uploaded, set at upload and never changed: the orphan sweep owns it.
-- link_seq counts the times the item (or its collection) went to the trash; a signed link signs it, so a restore does
-- not revive old links. An upload session carries the collection to its item.
ALTER TABLE media ADD COLUMN collection TEXT;
ALTER TABLE media ADD COLUMN form_upload INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN link_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media_uploads ADD COLUMN collection TEXT;
CREATE INDEX media_collection ON media(collection) WHERE collection IS NOT NULL;
UPDATE settings SET value = '13' WHERE key = 'schema_version';
