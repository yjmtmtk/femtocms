-- Entry revisions: the state an entry had before each content change. updated_by is the key that wrote the content.
-- Both are new and nullable/unused for a 0.2.0 Worker. No foreign key: permanent deletes remove revisions themselves.
ALTER TABLE entries ADD COLUMN updated_by TEXT;
CREATE TABLE entry_revisions (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL,
  slug TEXT, status TEXT NOT NULL CHECK (status IN ('draft','published')),
  data TEXT NOT NULL, published_at TEXT,
  authored_by TEXT, replaced_by TEXT, replaced_at TEXT NOT NULL
);
CREATE INDEX entry_revisions_entry ON entry_revisions(entry_id, replaced_at);
