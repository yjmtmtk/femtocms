-- Schema 20 (femtocms 0.37.0): restricted collections (closed to "*") and child keys with a table of their own.
ALTER TABLE collections ADD COLUMN restricted INTEGER NOT NULL DEFAULT 0 CHECK (restricted IN (0, 1));
-- NULL: the key has its user's rights; else a role table (canonical JSON), met with the user's table at every request.
ALTER TABLE keys ADD COLUMN roles TEXT CHECK (roles IS NULL OR (json_valid(roles) AND json_type(roles) = 'object'));
-- Every authenticated request reads the restricted names: only these rows are read.
CREATE INDEX collections_restricted ON collections (name) WHERE restricted = 1 AND deleted_at IS NULL;
UPDATE settings SET value = '20' WHERE key = 'schema_version';
