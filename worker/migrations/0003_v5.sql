-- Schema 5 (femtocms 0.12.0): former slugs. When an entry's slug changes, the old one points at the entry, so a read by
-- it still finds the entry and rendered pages redirect the old URL. Taking a slug deletes its row: the holder wins.
CREATE TABLE entry_former_slugs (
  collection_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  replaced_at TEXT NOT NULL,
  PRIMARY KEY (collection_id, slug)
);
CREATE INDEX entry_former_slugs_entry ON entry_former_slugs(entry_id);
UPDATE settings SET value = '5' WHERE key = 'schema_version';
