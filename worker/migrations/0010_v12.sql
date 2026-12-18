-- Schema 12 (femtocms 0.25.0): the submitter role, user scopes, key expiry and key write limits.
-- users.role has a CHECK listing the roles, and SQLite cannot change a CHECK in place, so the users table is rebuilt exactly
-- as 0007_v9.sql does: a new table with the new CHECK (and the new users.collections), every row copied with its rowid
-- (users list breaks created_at ties by rowid), the old table dropped and the new one renamed to users.
-- keys.user_id REFERENCES users(id). Never rename the old table first: a rename rewrites keys' REFERENCES to the renamed
-- table, which is then dropped. Dropping users and renaming users_new keeps keys' REFERENCES users(id) as written.
-- defer_foreign_keys moves the foreign key checks to the end of the transaction, so the moment without a users table is
-- allowed. It is switched off before the end on purpose: DROP TABLE deletes every row first and counts every key as a
-- deferred violation, which COMMIT would refuse even though every key has its user again after the rename. Switching it
-- off clears that count; nothing real is cleared, since every key's user is copied.
-- users_new is created without IF NOT EXISTS: a leftover half state stops here instead of being reused.
-- users.collections: a JSON array of collection names the user is limited to, or NULL for no limit (every user so far).
PRAGMA defer_foreign_keys = on;
CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','manager','editor','contributor','reader','submitter')),
  created_at TEXT NOT NULL,
  removed_at TEXT,
  collections TEXT
);
INSERT INTO users_new (rowid, id, name, role, created_at, removed_at) SELECT rowid, id, name, role, created_at, removed_at FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
PRAGMA defer_foreign_keys = off;
-- keys.expires_at: an ISO time after which the key is refused, or NULL (never expires).
-- keys.limits: a JSON array of {count, per} write limits, or NULL (no limit).
ALTER TABLE keys ADD COLUMN expires_at TEXT;
ALTER TABLE keys ADD COLUMN limits TEXT;
-- key_counts: writes counted per key and window (per is the window length, window_start its first moment).
CREATE TABLE key_counts (
  key_id TEXT NOT NULL,
  per TEXT NOT NULL,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key_id, per, window_start)
);
UPDATE settings SET value = '12' WHERE key = 'schema_version';
