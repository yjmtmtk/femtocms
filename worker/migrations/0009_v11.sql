-- Schema 11 (femtocms 0.23.2): who uploaded each media item, so a contributor can move its own unused uploads and the
-- uploader can delete its own unused media for good. media_versions.created_by already names who wrote each version,
-- but old versions are dropped, so the uploader is kept on the item: version 1's author where that row is still there,
-- else NULL (nobody's). No foreign key: removed users keep their rows, and imported media has no uploader.
ALTER TABLE media ADD COLUMN created_by TEXT;
UPDATE media SET created_by = (SELECT v.created_by FROM media_versions v WHERE v.media_id = media.id AND v.version = 1);
UPDATE settings SET value = '11' WHERE key = 'schema_version';
