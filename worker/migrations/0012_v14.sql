-- Schema 14 (femtocms 0.29.0): stored entry data holds only fields the collection defines (top level, and inside a list's
-- object items). Removing a field used to leave its values behind; from 0.29.0 a removal deletes them, and this clears
-- what earlier removals left (in the trash and in trashed collections too). Each entry it changes first gets a revision of
-- the row as it was (replaced_by NULL, authored_by the last editor, replaced_at the time of this migration), so nothing
-- is lost for good while revisions are kept. Entries that hold only defined fields are not touched; a list value that is
-- not an array and a list item that is not an object stay as they are.
-- The stale-key test is written twice (the INSERT and the UPDATE must select the same rows). The rewrite keeps every
-- defined key with its value as JSON (booleans stay booleans) and the order of list items. Each scalar subquery is wrapped
-- in json(...): some SQLite builds (3.54) drop the JSON subtype across a subquery, which would store a list as a string.
INSERT INTO entry_revisions (id, entry_id, slug, status, data, published_at, unpublish_at, authored_by, replaced_by, replaced_at)
SELECT 'r_' || lower(hex(randomblob(6))), e.id, e.slug, e.status, e.data, e.published_at, e.unpublish_at, e.updated_by, NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM entries e JOIN collections c ON c.id = e.collection_id
WHERE EXISTS (
  SELECT 1 FROM json_each(e.data) j
  WHERE NOT EXISTS (SELECT 1 FROM json_each(c.fields) fd WHERE fd.value ->> '$.name' = j.key)
    OR EXISTS (
      SELECT 1 FROM json_each(c.fields) fd
      WHERE fd.value ->> '$.name' = j.key AND fd.value ->> '$.type' = 'list' AND j.type = 'array'
        AND EXISTS (
          SELECT 1 FROM json_each(e.data, j.fullkey) i, json_each(CASE WHEN i.type = 'object' THEN i.value END) k
          WHERE NOT EXISTS (SELECT 1 FROM json_each(fd.value, '$.fields') s WHERE s.value ->> '$.name' = k.key)))
);
UPDATE entries AS e SET data = (
  SELECT json_group_object(j.key,
    CASE WHEN fd.value ->> '$.type' = 'list' AND j.type = 'array' THEN json((
      SELECT json_group_array(
        CASE WHEN i.type = 'object' THEN json((
          SELECT json_group_object(k.key, json(i.value -> k.fullkey)) FROM json_each(i.value) k
          WHERE k.key IN (SELECT s.value ->> '$.name' FROM json_each(fd.value, '$.fields') s)))
        ELSE json(e.data -> i.fullkey) END
        ORDER BY i.key)
      FROM json_each(e.data, j.fullkey) i))
    ELSE json(e.data -> j.fullkey) END)
  FROM json_each(e.data) j JOIN json_each(c.fields) fd ON fd.value ->> '$.name' = j.key)
FROM collections c
WHERE c.id = e.collection_id AND EXISTS (
  SELECT 1 FROM json_each(e.data) j
  WHERE NOT EXISTS (SELECT 1 FROM json_each(c.fields) fd WHERE fd.value ->> '$.name' = j.key)
    OR EXISTS (
      SELECT 1 FROM json_each(c.fields) fd
      WHERE fd.value ->> '$.name' = j.key AND fd.value ->> '$.type' = 'list' AND j.type = 'array'
        AND EXISTS (
          SELECT 1 FROM json_each(e.data, j.fullkey) i, json_each(CASE WHEN i.type = 'object' THEN i.value END) k
          WHERE NOT EXISTS (SELECT 1 FROM json_each(fd.value, '$.fields') s WHERE s.value ->> '$.name' = k.key)))
);
UPDATE settings SET value = '14' WHERE key = 'schema_version';
