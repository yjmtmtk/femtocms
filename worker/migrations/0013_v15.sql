-- Schema 15 (femtocms 0.31.0): why. `message` is the caller's one-line reason for the write that made the row (NULL: none
-- given). On a revision it is the message of the save that replaced that version (it pairs with replaced_by).
ALTER TABLE activity ADD COLUMN message TEXT;
ALTER TABLE entry_revisions ADD COLUMN message TEXT;
-- Media rows name the file's collection from now on (NULL: a public file). Rows written before take their file's collection
-- when the file is still stored (in the trash too). A row whose file is gone gets '' (unknown): only managers and admins see
-- it, since it may be about a private file of any collection.
UPDATE activity SET collection = (SELECT m.collection FROM media m WHERE m.id = activity.target_id)
  WHERE target_type = 'media' AND collection IS NULL
    AND EXISTS (SELECT 1 FROM media m WHERE m.id = activity.target_id AND m.collection IS NOT NULL);
UPDATE activity SET collection = ''
  WHERE target_type = 'media' AND collection IS NULL
    AND NOT EXISTS (SELECT 1 FROM media m WHERE m.id = activity.target_id);
CREATE INDEX IF NOT EXISTS activity_collection ON activity(collection, at);
-- A scoped reader's public-file rows, newest first, without walking the user, key and site rows that also have no collection.
CREATE INDEX IF NOT EXISTS activity_public_media ON activity(at) WHERE target_type = 'media' AND collection IS NULL;
UPDATE settings SET value = '15' WHERE key = 'schema_version';
