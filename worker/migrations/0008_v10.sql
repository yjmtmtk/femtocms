-- Schema 10 (femtocms 0.22.0): the activity log. One row per recorded operation: who (user and key, as name snapshots),
-- what (action and target, with a title or name snapshot) and when. No foreign keys: rows outlive users, keys and entries.
-- id is a rowid: no id to make per row, and a stable order for rows with the same time. Only retention removes rows.
-- IF NOT EXISTS: running this file again over a schema 10 database changes nothing.
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_id TEXT, user_name TEXT, key_id TEXT, connection TEXT,
  action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT,
  collection TEXT, label TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS activity_at ON activity(at);
CREATE INDEX IF NOT EXISTS activity_target ON activity(target_type, target_id);
UPDATE settings SET value = '10' WHERE key = 'schema_version';
