# femtocms 0.15.0 design: safe schema changes, faster writes, idempotent uploads

Status: approved by the owner ("オススメで"), 2026-12-15. Target release: 0.15.0.

## Why

A real project (a corporate site plus a product catalog of about 2,630 entries, run by a staff member through an AI)
used femtocms 0.14.0 and reported where it hurt. The owner chose what to fix now. All of it is the same theme: **a
large site run by an AI must not have accidents, and must not be slow enough that the AI gives up.**

What happened there:

- Renaming a field (`name` → `title`) with `collections update` made 1,740 values disappear from the API. They were
  not deleted (stored data keeps keys the schema no longer has, `persistable` in entries.ts), but nobody could tell.
- The collection used `name`, so `data-document-title`, `og:title` and the page title silently did nothing.
- A published product could reference a draft facet; the public API then shows null and nobody notices.
- In production one write took about 1.4 s (PATCH ≈ 0.8 s, publish ≈ 0.5–0.7 s) while reads took 0.2–0.4 s; with 4
  parallel writers some requests failed with `500 internal`, and the same request succeeded when sent again.
- A failed import uploaded about 300 files twice. `media prune` would not list them for 24 hours, and `media delete`
  takes one id and does not check whether an entry uses the file.

## Goals

1. Removing or renaming a field that holds values is never silent: a rename moves the values; a removal needs explicit
   confirmation.
2. A collection without a `title` text field gets told why the title features do not work, and how to fix it.
3. Publishing an entry that references drafts says so (a warning, not an error).
4. A transient D1 failure is never `500 internal`: it is `503` with `Retry-After`, retried where that is safe.
5. Writes stop overloading D1 (index the unique fields) and make about 3 sequential D1 round trips instead of 10
   (measured on real Cloudflare before and after).
6. Uploading the same bytes again returns the existing file instead of a new one (single-request uploads).
7. `media delete` takes several ids and refuses files that entries use, unless forced.
8. `media prune` waits 1 hour for new files, not 24.
9. Docs: the gaps the report found.

## Non-goals (decided with the owner; the report's other proposals)

- A `titleField` setting. A warning plus a safe rename to `title` covers it without a new concept.
- Batch write endpoint, upsert by slug, `distinct`, field projection in `expand`, `images.0`, `data-group-by`,
  JSON-LD, `site/_worker.js`. An AI or a site's own Worker can do these, or the need is not proven yet. The batch
  endpoint is reconsidered only if goal 5 does not bring writes near read latency.
- Raising the list `limit` above 100 (next release, with number formats and select labels).
- Changing a field's type when it holds values (not reported; unchanged).
- Dedupe for upload sessions (multipart): the whole content is not known until the end, and `--resume` already keeps
  a retried large upload from becoming a second file.
- Backfilling hashes for files uploaded before 0.15.0.

## Anti-goals

- Anything that makes an ordinary edit slower, or the common path longer to explain.
- A destructive default: no new operation deletes data without the trash or an explicit flag.

## Design

### 1. Field removal and rename (`collections update`)

- A field definition may carry `renamedFrom: "<old name>"` in an update. When the current definition has the old
  name and not the new one, the update moves every value from the old key to the new key in **all entries of the
  collection (trash included) and their revisions**, in the same D1 batch as the definition change. Values move as
  JSON (`json_set(data, '$.new', json(data -> '$.old'))` then `json_remove`, or an equivalent that keeps numbers,
  arrays and objects intact). Unique checks keep working because they read `data` by name.
- The precondition (old name in the current definition, new name not) means any data already stored under the new key
  is hidden leftover data (from a field removed earlier). The move therefore makes the new key exactly what the old key
  was: the old value when the old key is present, and no new key when it is absent. Revisions follow the same rule, so
  restoring an old revision never comes back with the renamed field empty. (Builder check, my call.)
- Atomic: one UPDATE for entries and one for revisions, in the same D1 batch as the definition change, so readers never
  see a half-moved collection. If D1 refuses the batch (time limit), nothing changes and the error says so. The docs note
  that a rename writes every entry and revision row of the collection (D1's daily row-write quota on the Free plan is
  100,000). (Builder check, my call; chunking was rejected because a half-moved state is visible.)
- Top-level fields only. `renamedFrom` on a field inside a `list` is `validation_failed` with a hint that the AI can
  rewrite the entries itself. The removal check below does cover nested fields (`list.sub`), because counting their
  values is a cheap `json_each` query. (Builder check, my call.)
- When the collection's `href` uses a placeholder for a renamed or removed field, the update answers with a warning
  (URLs and the sitemap would go empty).
- `renamedFrom` is not stored in the saved definition. When the old name is already gone and the new name exists, it
  is ignored, so running the same definition file twice is safe.
- `renamedFrom` naming a field that does not exist (and the new name not existing either) is `validation_failed`.
- Removing a field (it is in the current definition, not in the new one, and nothing renames from it) while any entry
  of the collection (trash included) has a value for it is refused: `conflict`, with the field names and the number
  of entries that hold values, and a hint naming both ways out (`renamedFrom` to rename, `allowRemove` to remove).
- `allowRemove: ["<field>", …]` (nested fields as `list.sub`) in the update body confirms removals. The values stay in storage as today (adding a
  field with the same name later shows them again); the docs say so. CLI: `collections update … --allow-remove <field>`
  (repeatable). MCP `update_collection` gets the same `allowRemove` parameter and documents `renamedFrom`.
- Not covered: a site page that names the old field (`data-field`, `data-sort`, `data-filter`, `href` placeholders).
  The update result lists renamed fields, and the guide tells the AI to update pages and run `femtocms check`.

### 2. Collections without a `title` field

- `collections create` and `collections update` answer with `warnings` (an array of strings) when the collection (list
  or single) has no top-level field named `title`, whatever its type: the page title, `og:title` and the built-in markup's heading use `title`;
  rename the field with `renamedFrom` to use them. The CLI prints warnings to stderr; MCP returns them.
- `femtocms check` warns when a page uses `data-document-title` on an entry embed whose collection has no `title`
  field.
- RSS keeps its fallback (first text field). Rendering does not get a fallback: it has no schema at hand, and one
  documented name is simpler than a guess.

### 3. Publishing with draft references

- Whenever the written entry is (or becomes) published — `publish`, `create` with publish, and `update` of a published
  entry — all reference values of the resulting data are checked (not only those in the patch), and the answer carries
  `warnings` when a reference field points at an entry that is not published (draft, scheduled for later, or
  unpublished by `unpublishAt`). Each warning names the field path and the referenced id and says the public sees
  null there. The write still succeeds.
- Out of scope: the reverse direction (unpublishing or trashing an entry that published entries reference). Noted for a
  later release.
- The check reuses the lookup `assertRefs` already makes (add the referenced entry's status and times to that query),
  so it costs no extra round trip.
- CLI prints warnings to stderr; MCP and HTTP return `warnings` beside the entry. Exact response shape is left to the
  builder, but it must not change the entry object itself (a sibling field or a wrapper that existing clients ignore).

### 4. Transient D1 errors → 503

Measured on real Cloudflare (2026-12-15, throwaway site, ~1–4k products of ~2.2 KB, D1 in APAC): every one of 514
captured 500s was `Error: D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.` The
error object has no retryable flag, so it is recognised by message. 76–93 % of them happened at the first query (the
key lookup), before anything was written; some happened in reads after the write had committed, so the client got a
500 for a saved entry.

- Classify by message: `/D1 DB is overloaded/i`, plus the transient messages Cloudflare documents for D1 ("Network
  connection lost", "Requests queued for too long", "Too many requests queued"). They become
  `503 {"error":{"code":"unavailable","message":…,"hint":…,"retrySafe":…}}` with `Retry-After: 1`.
- Rule: **never repeat a write automatically when it may have applied.** The Worker tracks whether a statement that
  writes had been sent when the error happened; when it had not, `retrySafe: true`.
- Inside the Worker, a pure read query (no write in the statement or batch) that fails with a transient error is tried
  again up to 2 times with a short jittered backoff (50–150 ms). Writing batches are never retried there.
- The CLI client retries a 503 up to 3 times with backoff for GET requests and for 503s with `retrySafe: true`;
  otherwise it prints the error with a hint (PATCH and publish can be repeated safely; a create may have succeeded, so
  look it up by slug or unique value first).
- MCP tools return `unavailable` with the same `retrySafe` and hint; the AI decides. (Builder check, my call.)
- Unknown errors stay `500 internal`.

### 5. Faster writes: index the unique fields, fewer round trips

Measured (instrumented build, ~2,750 products): one PATCH or publish makes **10 sequential D1 round trips** of about
15 ms each (≈150 ms of the Worker's ≈207 ms), and the `unique` check scans the whole collection **three times** per write
(`assertUnique`, and the guards in the revision INSERT and the UPDATE): ≈8,500 rows read and 38 of 39 ms of SQL. That
scan is what overloads D1: at 4 writers and 2.8k products, 74 % of requests failed; at 8 writers, 54–86 % at every size.
With one expression index on the unique field, a write read 250 rows and used 2.2 ms of SQL, and 8 writers ran 944
entries/min, 16 writers 1,322/min, with **no errors**.

**5a. An index for every unique field (the main fix).**

- For each field name `<f>` that is `unique: true` in any collection, the database has
  `CREATE INDEX entries_unique_<f> ON entries(collection_id, json_extract(data, '$.<f>'))`. One index per field name
  serves every collection that has a unique field of that name. A partial index (`WHERE collection_id = '<id>'`) is not
  used: the queries bind the collection id, and SQLite then cannot prove the partial index applies. The expression text
  must be exactly what `unique.ts` queries (`json_extract(<alias>.data, '$.<f>')` matches as long as the column and the
  path are the same; the builder verifies with `EXPLAIN QUERY PLAN` in a test).
- Created when a collection gains a unique field (create, update, `renamedFrom` onto a unique field, import, deploy
  transfer); dropped when no live or trashed collection has a unique field of that name any more (collection purge,
  `unique` removed, rename). Field names match `FIELD_NAME_RE`, so they are safe in the DDL.
- Existing sites: after the schema-7 migration, `dev`, `deploy` and `upgrade` make sure every existing unique field has
  its index (an idempotent step the Worker runs, for example on the first admin request after the migration, or the
  CLI calls after migrating; the builder picks one and tests it on a version 6 database).
- Index creation on a large collection takes a moment once; the docs say so.

**5b. From 10 round trips to about 3.**

- Auth, the collection and the entry row are read in one `db.batch`; authorisation is decided after it returns.
- `assertRefs` and `assertUnique` run together (one batch, or `Promise.all`).
- Nothing is read after the write batch: the saved record comes from the batch itself (a `SELECT` as its last
  statement), the collection already loaded is passed on instead of being fetched again, and the owners and user names
  that `entryOut` needs come from the lookups already made (or one batch). This also removes "saved, but the client got
  a 500".
- The same for create (9 trips today), GET by id (6) and the public list (4): fetch the collection once.
- Target: PATCH and publish in 3 sequential trips. Acceptance: a real-Cloudflare run on the same data shape before and
  after: PATCH/publish p50 at 1 writer, and errors at 4 and 8 writers (target: none at 8 writers with ~3k entries).
- Not in scope: Smart Placement, caching collection definitions across requests.

### 6. Same bytes, same file

- `media_versions` gets an `md5` column (schema 7). For a single-part store, R2 computes the MD5 itself
  (`R2Object.checksums.md5`), so the Worker spends no CPU and the value cannot be forged by the client. The builder
  must confirm R2 and miniflare both return it; if miniflare does not, compute it in the Worker for tests only, or
  use `crypto.DigestStream`.
- `md5` is stored for every version R2 gives one for (imports through `PUT /api/media/:id` and replaces included), but
  only new uploads look for a match.
- After a single-part upload is stored (raw, multipart form, base64, `--url` with a known length), look up a **live**
  media (not in the trash) whose **current** version has the same `md5` and size. If one exists, delete the object just
  written and answer `200` with that media and `existing: true`; otherwise answer `201` as today.
- `?new=1` (CLI `--new`, MCP `new: true`) skips the lookup, for a second media with its own `alt`.
- On a match the existing media keeps its own `alt` and filename; an `alt` sent with the upload is not applied (changing
  alt needs an editor, an upload only a contributor). `existing: true` and the docs make this visible. (Builder check,
  my call.)
- The CLI computes the MD5 locally and asks first (`GET /api/media?md5=<hex>&size=<n>`), so a duplicate is not sent
  at all; the server-side check still runs for every other client and for a race between two uploads.
- Not deduplicated: replace (a new version of the same id), upload sessions, the import's `PUT /api/media/:id`.
- The docs and guide say: uploading again is safe; the answer tells whether it is a new file.

### 7. `media delete` for several ids, with an in-use check

- CLI `media delete <id...>`; HTTP `POST /api/media/delete` `{ ids, force? }` (the existing `DELETE /api/media/:id`
  stays and gets `?force=1`); MCP `delete_media` takes `ids` (and still `id`). Admin only, as today. Up to 1,000 ids.
- In use = the current data of an entry that is not in the trash mentions the id (any field, list item or Markdown
  link). Revisions and trashed entries do not count here (unlike prune), because the question is "will a page break".
- Without `force`, if any id is in use, nothing moves: `conflict` listing each id in use with up to 5 entries
  (collection and slug or id) that use it. With `force`, all move.
- Unknown or already-trashed ids: `not_found` listing them, nothing moves.
- One query finds the uses for all ids (for example `json_each` over the ids joined with `instr(entries.data, id)`).

### 8. `media prune` grace: 1 hour

- `PRUNE_MIN_AGE_MS` becomes 1 hour. CLI help, `usage`'s "recent" bucket description, reference and guide follow.

### 9. Docs

- README: say where the field types are listed and that `file` exists (the report missed it).
- Reference: the Markdown `/media/<id>` form (it already exists and is followed by prune and replace) gets an example
  under "Media and files".
- Reference, `femtocms/render` section: a site Worker that caches rendered pages must put the page version (ETag) in
  the cache key, or it serves pages pointing at old CSS right after a deploy.
- Reference: reading a whole public collection page by page (`fields=`, `limit=100`, `offset`) for a client-side
  search index is a supported pattern; show it.
- CHANGELOG, guide (`renamedFrom`, `allowRemove`, warnings, safe re-upload, delete with in-use check).

## Constraints

- Philosophy: very small; add only what an AI cannot reproduce; AI may do undoable operations; refinement over
  compatibility before 1.0.
- Every change works the same in `dev` (miniflare), `deploy` (Workers + D1 + R2) and the PHP server where it applies
  (the PHP server only renders; it is not affected by 1–8 except through the API's output).
- Schema 7 migration must apply in place to a version 6 database (`dev`, `deploy`, `upgrade`).
- embed.js size unchanged (nothing here touches it).
- Gate: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Approaches considered

- Rename: `renamedFrom` in the definition (chosen) vs a separate `collections rename-field` command vs a `titleField`
  setting. `renamedFrom` keeps definition files declarative and idempotent, and a separate command is one more thing
  to learn.
- Removal: refuse with counts plus `allowRemove` (chosen) vs deleting values on removal vs a soft warning. Refusing
  stops the accident; values stay so the removal is undoable.
- Transient errors: 503 + client retry (chosen) vs retrying inside the Worker. Retrying a write inside the Worker
  risks doubling the work under load; the client can back off.
- Dedupe: R2's MD5 after storing plus a CLI pre-check (chosen) vs a client-sent SHA-256 verified by R2 vs computing
  SHA-256 in the Worker. R2's own checksum costs the Worker nothing and needs no trust in the client; the pre-check
  saves the bytes. (The owner was told SHA-256 earlier; the property they agreed to — same bytes return the same file,
  nothing forged — holds.)
- Bulk delete: all-or-nothing with an in-use list (chosen) vs partial success. All-or-nothing is easier for an AI to
  reason about and to retry.

## Left to the builder

- The exact SQL for the rename migration and the uses query; the `warnings` response shape; how the write flag for
  `retrySafe` is tracked; how 5b's batches are shaped; when existing sites get their unique indexes (5a); the CLI's
  MD5 pre-check details.
