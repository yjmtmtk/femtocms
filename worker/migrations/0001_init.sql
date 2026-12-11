CREATE TABLE collections (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, label TEXT, description TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('list','single')), public INTEGER NOT NULL DEFAULT 1,
  fields TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
);
-- A user is a person or a service. The owner is "u_owner", always an admin, never removed. Names are unique in any case.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','editor','contributor','reader')),
  created_at TEXT NOT NULL,
  removed_at TEXT
);
-- A key is only a credential of one user. Only the SHA-256 and the first 16 characters of the plaintext are stored.
CREATE TABLE keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  label TEXT, -- what uses the key (claude-code, site-server); a name for humans, never used for auth or authorship
  created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
);
CREATE INDEX keys_user ON keys(user_id);
-- created_by / updated_by hold user ids (NULL = nobody's). No foreign key: imported entries may name unknown users.
CREATE TABLE entries (
  id TEXT PRIMARY KEY, collection_id TEXT NOT NULL REFERENCES collections(id),
  slug TEXT, status TEXT NOT NULL CHECK (status IN ('draft','published')),
  data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT,
  deleted_at TEXT, trashed_with TEXT,
  created_by TEXT, updated_by TEXT,
  review_requested_at TEXT
);
CREATE UNIQUE INDEX entries_slug ON entries(collection_id, slug) WHERE slug IS NOT NULL;
CREATE INDEX entries_list ON entries(collection_id, deleted_at, status, published_at);
-- The state an entry had before each content change. authored_by / replaced_by hold user ids.
-- No foreign key: permanent deletes remove revisions themselves.
CREATE TABLE entry_revisions (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL,
  slug TEXT, status TEXT NOT NULL CHECK (status IN ('draft','published')),
  data TEXT NOT NULL, published_at TEXT,
  authored_by TEXT, replaced_by TEXT,
  replaced_at TEXT NOT NULL
);
CREATE INDEX entry_revisions_entry ON entry_revisions(entry_id, replaced_at);
CREATE TABLE media (
  id TEXT PRIMARY KEY, filename TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL,
  width INTEGER, height INTEGER, alt TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, deleted_at TEXT
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- The CLI reads this before applying migrations (dev, deploy, upgrade). Each later migration that changes the schema sets the new number.
INSERT INTO settings (key, value) VALUES ('schema_version', '1');
