-- Schema 19 (femtocms 0.36.0): one role table per user, and delegated invites.
-- users.role and users.collections become users.roles, a JSON object of collection names (or "*", every other collection)
-- to roles: a user without collections gets {"*": "<role>"}, a user limited to collections gets that role in each of them
-- (names sorted, as the code writes a table). users.can_invite (0 or 1) says whether the user may invite people;
-- users.invited_by is the delegate's user id when a delegate created the user (only an admin's independence clears it).
-- SQLite cannot drop a CHECK in place, so the users table is rebuilt exactly as 0010_v12.sql does: a new table, every row
-- copied with its rowid (users list breaks created_at ties by rowid), the old table dropped and the new one renamed to users.
-- keys.user_id REFERENCES users(id). Never rename the old table first: a rename rewrites keys' REFERENCES to the renamed
-- table, which is then dropped. Dropping users and renaming users_new keeps keys' REFERENCES users(id) as written.
-- defer_foreign_keys moves the foreign key checks to the end of the transaction, so the moment without a users table is
-- allowed. It is switched off before the end on purpose: DROP TABLE deletes every row first and counts every key as a
-- deferred violation, which COMMIT would refuse even though every key has its user again after the rename. Switching it
-- off clears that count; nothing real is cleared, since every key's user is copied.
-- users_new is created without IF NOT EXISTS: a leftover half state stops here instead of being reused.
PRAGMA defer_foreign_keys = on;
CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  roles TEXT NOT NULL CHECK (json_valid(roles) AND json_type(roles) = 'object'),
  can_invite INTEGER NOT NULL DEFAULT 0 CHECK (can_invite IN (0, 1)),
  invited_by TEXT,
  created_at TEXT NOT NULL,
  removed_at TEXT
);
INSERT INTO users_new (rowid, id, name, roles, created_at, removed_at)
  SELECT rowid, id, name,
    CASE WHEN collections IS NULL THEN json_object('*', role)
         ELSE (SELECT json_group_object(value, users.role) FROM (SELECT value FROM json_each(users.collections) ORDER BY value)) END,
    created_at, removed_at FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
PRAGMA defer_foreign_keys = off;
-- A delegate's invitees (list_users, the activity log and the delegate's reach read them by invited_by).
CREATE INDEX users_invited_by ON users (invited_by) WHERE invited_by IS NOT NULL;
UPDATE settings SET value = '19' WHERE key = 'schema_version';
