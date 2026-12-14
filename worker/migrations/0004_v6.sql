-- Schema 6 (femtocms 0.14.0): file versions and upload sessions. `media.version` is the current version number; the
-- current version's filename, type, size and dimensions stay on the media row. Every stored version has a row in
-- `media_versions` that points at its R2 object: version 1 of an existing item is the object it already has
-- (`media/<id>`, nothing is copied); later versions get their own key (`media-v/<id>/<tag>`).
ALTER TABLE media ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
CREATE TABLE media_versions (
  media_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  created_at TEXT NOT NULL,
  created_by TEXT,
  PRIMARY KEY (media_id, version)
);
INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by)
  SELECT id, 1, 'media/' || id, filename, mime_type, size, width, height, created_at, NULL FROM media;
-- Multipart upload sessions. Expired ones are aborted and removed lazily when a new session starts (cron is opt-in).
CREATE TABLE media_uploads (
  id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  r2_upload_id TEXT NOT NULL,
  media_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('new', 'replace', 'import')),
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  part_size INTEGER NOT NULL,
  parts TEXT NOT NULL DEFAULT '[]',
  alt TEXT NOT NULL DEFAULT '',
  created_by TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX media_uploads_expires ON media_uploads(expires_at);
UPDATE settings SET value = '6' WHERE key = 'schema_version';
