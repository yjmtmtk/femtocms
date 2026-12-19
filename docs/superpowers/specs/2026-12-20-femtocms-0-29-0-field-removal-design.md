# femtocms 0.29.0 design: removing a field deletes its values; changing a rule counts what no longer fits

Against main 89a6c19 (0.28.0 released). Source: audit findings F1 and F2. Owner decisions (binding): removing a field
really deletes its values, undoable through revisions; writes store only defined fields; Q1 (a) a migration deletes values
left by earlier removals; Q2 (a) a type change keeps values and warns; Q3 (a) the rule-change count covers what
validateData checks plus `unique`.

## 0. What the code does today (verified on 89a6c19)

- `updateCollection` (worker/src/core/collections.ts:409–543): `plannedRemovals` (:323) finds top-level fields that are
  neither kept nor renamed, and `list.sub` sub-fields a kept list drops. One `countEntries` query counts holders (trash
  included, stored `null` not counted); a removal with holders that `allowRemove` does not name is `409 conflict`. Nothing
  is written to entry data on removal: the values stay. The batch is `[privateFilesGuard when going public], save,
  ...renameStatements, ...ledger assertions, ...log row`.
- **A type change is not a removal**: `plannedRemovals` matches by name only, so `text` -> `number` keeps every stored
  string. Reads show it, the next save is refused, export drops it with a `dropped` row. docs/reference.md:153 wrongly calls
  a type change "a remove plus an add".
- `persistable` (worker/src/core/write-plan.ts:147; callers write-plan.ts:252, :304, :325 and entries.ts:535 restore)
  merges stored top-level keys the schema does not know back into every save. Inside a `list`, unknown sub-keys are already
  dropped on the next write.
- Export (`exportableData`, transfer.ts:88) walks defined fields only: stale keys vanish with no `dropped` row.
- A revision is the row *before* a save (revisions.ts): the value now in `entries.data` is in no revision. So the removal
  itself must write one.
- Rename (`renameStatements`, collections.ts:365) moves values in entries and revisions; for rows holding the target but
  not the source it deletes the target. The `overwritten` conflict (collections.ts:467) exists only because removed values
  linger under a name.
- **Bug (0.27.1):** `holdsValueIn` (collections.ts:297) runs `json_type(j.value, '$.sub')` on every list item; a list item
  that is not an object (a string) makes SQLite throw `malformed JSON`, so removing a sub-field of such a list is a 500.
- Indexes are per field name (indexes.ts): `entries_unique_<f>`, `entries_index_<f>…` (partial), `entries_balance_<f>…`;
  `syncIndexes` after the save drops those no definition needs.
- Entry writes carry `definitionGuardOf`: a write that read the old definition fails, so it cannot put a removed field back.

## 1. Intent

Stored entry data always has the shape the schema gives it: every key is a defined field (top level and inside lists).
Undo goes through revisions. A rule change may leave non-conforming values (AI may fix them step by step), but never
silently: the update says how many and where.

## 2. Rules

### 2.1 Removing a field deletes its values

- The confirmation stays: a removed field (top-level or `list.sub`) that holds a value in any entry (trash included; stored
  `null` does not count) needs `allowRemove` naming it, else `409 conflict`. Hint text changes (2.5).
- In the **same D1 batch** as the new definition:
  1. **Snapshot:** one `INSERT INTO entry_revisions (id, entry_id, slug, status, data, published_at, unpublish_at,
     authored_by, replaced_by, replaced_at) SELECT 'r_' || lower(hex(randomblob(6))), id, slug, status, data, published_at,
     unpublish_at, updated_by, ?caller, ?now FROM entries WHERE collection_id = ? AND (<holds a value of any removed
     field>)`. Trash included. Entries holding only `null` get no revision.
  2. **Delete:** top-level fields: one `UPDATE entries SET data = json_remove(data, '$.a', '$.b', …) WHERE collection_id = ?
     AND (<holds a, null included> OR …)`; past 31 paths, nest `json_remove` calls (D1 allows 32 function arguments). Each
     `list.sub`: one `UPDATE` rebuilding the list:
     `json_set(data, '$.L', (SELECT json_group_array(CASE WHEN j.type = 'object' THEN json_remove(j.value, '$.S') ELSE
     json(data -> j.fullkey) END ORDER BY j.key) FROM json_each(data, '$.L') j))` where an object item holds `S` (null
     included). Non-object items kept as they are; item order kept (if aggregate `ORDER BY` is not supported under workerd,
     use an ordered subquery).
  3. Batch order: [private-files guard], save definition, snapshot INSERT, removal UPDATEs, rename moves, ledger assertions,
     log row. Removals use the names stored before the update (a list renamed in the same update is still under its old
     name here); the rename moves that follow rewrite the snapshot revisions too.
  4. `updated_at` / `updated_by` of entries do not change. Revisions are not pruned in the batch (the next save prunes).
- **Answer:** `removed: [{ field: "body", entries: 12 }, { field: "items.sku", entries: 3 }]`: removals that held a value,
  labels as `allowRemove` names them, same shape as `renamed`; absent when none. Activity row `collection.update` gets
  `detail.removed` (same array).
- **A field without values** (count 0) needs no `allowRemove`, writes no revision; the UPDATE still clears stored `null`s.
- **D1 refuses the batch** (not a FemtoError, and the update renames or removes): nothing changes; `payload_too_large`
  "The update did not finish in one database batch, so nothing was changed" (generalises `renameTooLarge`). Hint: "The
  collection has too many entries and revisions to change in one go." then, when it renames, the existing rename
  step-by-step sentence, and when it removes: "Remove step by step instead: clear the field a few entries at a time (save_entries,
  CLI entries batch, with {\"<field>\": null}; for a field inside a list, write the list without it), then
  remove it: a field without values needs no allowRemove."
- `allowRemove` naming a field that is not removed stays ignored.

### 2.2 Writes store only defined fields

- `persistable` goes: every save stores exactly the validated data, restore of a revision included.
- **Restore of a revision holding fields the collection no longer has** (top-level keys, and sub-keys of a list item, of
  defined lists): they are left out and the answer carries the warning
  `This revision holds values for fields the collection no longer has: body, items.sku. They were not restored. To bring them back, add the field again (collections update), then restore this revision again.`
  (names in revision key order, distinct; a list's sub-field as `list.sub`). A value whose field came back with another
  type fails as today (`validation_failed`).
- **Undo of a removal**, documented: add the field back (same name, a compatible type), then restore per entry the revision
  whose `replacedBy` is you and `replacedAt` the removal's time. It brings back the whole entry as it was then (later edits
  go too); to bring back only the field, read the revision and write the value with `update_entry`. Possible while the
  revision is kept (newest 20 per entry plus each author's newest), not across export/import. A trashed entry: restore it
  from the trash first.

### 2.3 Values from before 0.29.0 (Q1 a)

Migration `worker/migrations/0012_v14.sql`, `SCHEMA_VERSION = 14`: for every entry (trash and trashed collections
included) whose data holds a top-level key its collection does not define, or (in an array under a defined `list` field)
an object item with a key the list does not define: (1) insert a revision of the row (`replaced_by` NULL, `replaced_at` =
migration time as ISO `strftime('%Y-%m-%dT%H:%M:%fZ','now')`, `authored_by` = `updated_by`, id `'r_' ||
lower(hex(randomblob(6)))`), (2) rewrite `data` keeping only defined keys. Sketch (sqlite 3.51; `json(e.data -> j.fullkey)`
keeps every JSON type):

```sql
SELECT json_group_object(j.key,
  CASE WHEN fd.value ->> '$.type' = 'list' AND j.type = 'array' THEN (
    SELECT json_group_array(CASE WHEN i.type = 'object' THEN (
      SELECT json_group_object(k.key, json(i.value -> k.fullkey)) FROM json_each(i.value) k
      WHERE k.key IN (SELECT s.value ->> '$.name' FROM json_each(fd.value, '$.fields') s))
    ELSE json(e.data -> i.fullkey) END ORDER BY i.key) FROM json_each(e.data, j.fullkey) i)
  ELSE json(e.data -> j.fullkey) END)
FROM json_each(e.data) j JOIN collections c ON c.id = e.collection_id
JOIN json_each(c.fields) fd ON fd.value ->> '$.name' = j.key
```

Select rows by a separate "has a stale key" predicate (not `clean != data`: key order may differ). Then the invariant
holds everywhere, so these go: the `overwritten` conflict and its `holdsValue(r.to)` counts, "allowRemove names a rename's
target", and the docs/MCP/CLI text about leftover values. `renameStatements` stays (its `ELSE json_remove` is still right
for revisions). Upgrade note: Action needed.

### 2.4 Changing a field's rules or type warns with a count (Q2 a, Q3 a)

- **Checked fields:** each top-level field of the new definition that existed before (same name, or via `renamedFrom`)
  whose `type`, `maxLength`, `pattern`, `min`, `max`, `integer`, `options` or `multiple` differ, or, for a `list` kept as a
  list, whose sub-fields (matched by name, present before and after) differ in those. A changed field is checked against
  its whole new definition (a loosened rule counts 0). Not counted: `required`, `accept`, `maxSize`, a reference's
  `collection`, `balance` (still refused as today). A label/description-only change runs no query.
- **A type change keeps the values**: no conversion, no deletion; values not fitting the new type are counted.
- **How:** after the save batch and `syncIndexes`: one query `SELECT id, slug, data -> '$.a' AS v0, … FROM entries WHERE
  collection_id = ? AND (<holds a value of a> OR …) ORDER BY created_at, id LIMIT <cap + 1>`; per value,
  `validateData([newDef], { [name]: JSON.parse(v) }, { enforceRequired: false, ignoreUnknown: true, applyDefaults: false })`.
  Cap (values checked): Free 2,000, Paid 20,000, as `PlanLimits.ruleCheck`. Stored `null` is no value.
- **`unique` turned on** (field newly unique, or a unique field's type changed): one query per such field grouping
  non-empty values (`json_type` text or integer/real, not `''`), `HAVING COUNT(*) > 1`, reading up to 6 groups plus the
  totals (groups, entries).
- **Warnings** (in `warnings`; nothing refused; one per field, in definition order):
  - `"sku": 12 entries (trash included) hold a value that does not fit its new definition (does not match the pattern; too long), for example e_x1 (slug "spring-sale"), e_x2, e_x3, e_x4, e_x5. Each such entry is refused on its next save until the value is fixed or cleared ("sku": null), and export leaves the value out (listed in dropped).`
    — the slug is shown for the first example only, when it has one; up to 5 ids; `1 entry` singular; issue messages are
    validateData's own, distinct, first-seen order, joined by `; `. For a list sub-field the field label is `"items"` (the
    list) and messages are those of its items.
  - Cap reached: `"sku": at least 12 entries of the first 2,000 values checked (trash included) hold a value …` (same tail;
    number formatted with `toLocaleString("en-US")`).
  - Unique: `"sku" is now unique, but 3 values are each held by more than one entry (7 entries, trash included), for example "A-1" (e_x1, e_x2). These entries are refused on their next save until only one holds each value, and export keeps each value only on the oldest entry (listed in dropped).`
    — example is the first group (by value), up to 5 ids of it; a number value is shown bare.

### 2.5 Texts that change

- Conflict hint (removal): "If a field was renamed, give the new field renamedFrom with the old name and its values move.
  Otherwise removing it deletes its values from every entry (trash included); each entry keeps its content before the
  removal as a revision. To remove it/them, send allowRemove: [...] (CLI: --allow-remove ...)."
- MCP `update_collection` description: replace "The stored values are kept and come back when a field of the same name is
  added again." with "Their values are deleted from every entry (the result lists `removed`); each entry keeps its previous
  content as a revision (restore_revision brings them back once the field exists again). Changing a field's type or rules
  keeps the values; the result warns with a count of stored values that no longer fit." `allowRemove` param: "Fields this
  update may remove although entries hold values in them: \"body\", or \"items.sku\" for a field inside a list. A removed
  field's values are deleted (kept in each entry's revisions)." (rename-target sentence dropped).
- CLI `--allow-remove` help: "Remove this field although entries hold values in it (repeatable; list.sub for a field inside
  a list); its values are deleted (each entry keeps them in a revision)".
- MCP `restore_revision`: add "Values of fields the collection no longer has are not restored (the result warns)."

## 3. Edge cases

| Case | Behaviour |
|---|---|
| Type change, same name | Values kept, counted when they do not fit (2.4). To start a field afresh: remove it in one update, add it in the next. |
| Remove + add same name in one update | A type/rule change, not a removal. |
| Rename into a removed field's name | No conflict (nothing there). The rename's `ELSE json_remove` clears that name in revisions, so the removal's undo copies for that name go: documented. |
| `list.sub` removal | Rebuild statement; non-object items kept; snapshot as top-level. Fixes holdsValueIn (`json_type(CASE WHEN j.type = 'object' THEN j.value END, '$.sub')`). |
| List turned into another type | Not a sub-field removal; the values are counted as not fitting. |
| Whole list removed | Top-level `json_remove`. |
| Unique / field / balance index on the removed field | UPDATE runs with the index present; `syncIndexes` drops it if nobody needs it. |
| Ledger: removing the balance field | Allowed (needs `allowRemove` when lines hold amounts); values deleted, ledger ends, index dropped. Removing `by` while the balance names it stays `validation_failed`. |
| Image/file values removed | Media stays in use while a revision mentions it. Unchanged. |
| Trash | Values removed and snapshotted too. |
| Concurrent entry write | Its `definitionGuardOf` fails. |
| `href` naming the removed field | Existing warning. |
| Export | No hidden keys exist; no change in transfer.ts (comment only). |

## 4. D1 cost

One statement per removal inside the definition's batch: atomic, no Worker CPU. Per entry holding a value: about 3 row
writes plus one per index on the field (10,000 entries ≈ 30,000 of Free's 100,000 daily row writes, like a rename). The
count is one scan of the collection, capped; unique one grouped read per newly unique field. The migration is one
INSERT…SELECT and one UPDATE, once.

## 5. Docs, CHANGELOG, version

- docs/reference.md: "Changing the schema" (type change keeps values and warns; rule changes warn with a count; no "remove
  plus an add"); `unique` (turning it on warns with the duplicates); drop the leftover-values sentence in "Renaming a field";
  "Removing a field" (values deleted, revision per entry, `removed`, undo path, cost, step-by-step); Revisions (kept also by
  a removal; restore leaves out fields that no longer exist, with a warning; rename onto a removed name clears its undo
  copies); Workers plan cost note next to rename's.
- CHANGELOG `## 0.29.0`: Changed (removal deletes values; restore stores only today's fields), New (rule-change and unique
  warnings), Fixed (list sub-field removal with a non-object item), Action needed (migration to schema 14 deletes values of
  fields removed before 0.29.0, keeping a revision per entry; add a field back before upgrading if you meant to bring such
  values back; scripts that named a rename's target in allowRemove can drop it). The same Action needed in
  cli/assets/upgrade-notes.json.
- Version 0.29.0 in package.json, package-lock.json and cli/test/deploy.test.ts (as the 0.28.0 release commit did).
