-- OAuth 2.1 on MCP. A short-lived authorization code is kept as a hash; the key it produces is a child of the key that approved it.
CREATE TABLE oauth_codes (
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  parent_key_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
-- A key made by OAuth names the key that approved it and the client it was made for. Both are NULL for every other key.
ALTER TABLE keys ADD COLUMN parent_key_id TEXT;
ALTER TABLE keys ADD COLUMN client_id TEXT;
CREATE INDEX keys_parent ON keys(parent_key_id);
-- The CLI reads this before applying migrations (dev, deploy, upgrade). Keep it equal to SCHEMA_VERSION in core/schema.ts.
UPDATE settings SET value = '2' WHERE key = 'schema_version';
