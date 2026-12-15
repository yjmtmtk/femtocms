-- Schema 7 (femtocms 0.15.0): `media_versions.md5` is the MD5 of the version's bytes, so an upload of bytes the site already
-- holds can be recognized. It is null for every version that exists now and is filled in as versions are written.
ALTER TABLE media_versions ADD COLUMN md5 TEXT;
CREATE INDEX media_versions_md5 ON media_versions(md5);
UPDATE settings SET value = '7' WHERE key = 'schema_version';
