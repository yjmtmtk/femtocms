-- Schema 18 (femtocms 0.35.0): every media item has a version row. Schema 6 gave one to every item there was, but a Worker
-- older than 0.14.0 still running between that migration and the new deploy could write an item without one. The code
-- that read such items goes in 0.35.0, so their version 1 is written here as that code described it: the object the item
-- already has at media/<id>, with the item's own file details and no recorded uploader.
INSERT OR IGNORE INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by)
  SELECT id, version, 'media/' || id, filename, mime_type, size, width, height, created_at, NULL FROM media m
  WHERE NOT EXISTS (SELECT 1 FROM media_versions v WHERE v.media_id = m.id);
UPDATE settings SET value = '18' WHERE key = 'schema_version';
