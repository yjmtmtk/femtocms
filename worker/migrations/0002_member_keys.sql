-- Member keys: widen api_keys.role and add per-key permissions; track entry authorship and review requests.
-- SQLite cannot alter a CHECK constraint, so api_keys is rebuilt (hash stays UNIQUE).
CREATE TABLE api_keys_new (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','read','member')),
  permissions TEXT NOT NULL DEFAULT '[]',
  hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL, created_at TEXT NOT NULL,
  last_used_at TEXT, revoked_at TEXT
);
INSERT INTO api_keys_new (id, name, role, hash, prefix, created_at, last_used_at, revoked_at)
  SELECT id, name, role, hash, prefix, created_at, last_used_at, revoked_at FROM api_keys;
DROP TABLE api_keys;
ALTER TABLE api_keys_new RENAME TO api_keys;
ALTER TABLE entries ADD COLUMN created_by TEXT;
ALTER TABLE entries ADD COLUMN review_requested_at TEXT;
