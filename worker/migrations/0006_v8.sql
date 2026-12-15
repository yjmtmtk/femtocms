-- Schema 8 (femtocms 0.16.0): indexes that let lists, the webhook check, the trash and the media list read about as many
-- rows as they return. Creating them writes about one row per indexed row, once (3 per entry, 1 more per entry with
-- unpublish_at or deleted_at, 1 per media file and 1 more per trashed one).
-- entries_list (collection_id, deleted_at, status, published_at) sorted every page; two order indexes replace it:
-- entries_status serves sort=-publishedAt for the public (status is an equality there) and the draft and pending lists;
-- entries_recent serves the default order (newest first), status=all, the feed and the sitemap.
DROP INDEX IF EXISTS entries_list;
CREATE INDEX IF NOT EXISTS entries_status ON entries(collection_id, deleted_at, status, published_at DESC, id);
CREATE INDEX IF NOT EXISTS entries_recent ON entries(collection_id, deleted_at, published_at DESC, created_at DESC, id);
-- The webhook check's per-collection last change.
CREATE INDEX IF NOT EXISTS entries_updated ON entries(collection_id, updated_at);
-- The webhook check's entries that expire in a window.
CREATE INDEX IF NOT EXISTS entries_unpublish ON entries(unpublish_at) WHERE unpublish_at IS NOT NULL;
-- The trash.
CREATE INDEX IF NOT EXISTS entries_trashed ON entries(deleted_at) WHERE deleted_at IS NOT NULL;
-- The media list (newest first) and the media in the trash.
CREATE INDEX IF NOT EXISTS media_recent ON media(created_at);
CREATE INDEX IF NOT EXISTS media_trashed ON media(deleted_at) WHERE deleted_at IS NOT NULL;
UPDATE settings SET value = '8' WHERE key = 'schema_version';
