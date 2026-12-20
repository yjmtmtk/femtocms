-- Schema 16 (femtocms 0.32.0): where a key may be used from. where_rule is JSON {"ip": [...], "host": [...]} (each kind
-- optional, at least one; NULL: anywhere). A connection key (parent_key_id set) keeps NULL and follows its parent's rule.
-- refused_at is the last time the key was refused for being used from elsewhere (written at most once an hour).
ALTER TABLE keys ADD COLUMN where_rule TEXT;
ALTER TABLE keys ADD COLUMN refused_at TEXT;
UPDATE settings SET value = '16' WHERE key = 'schema_version';
