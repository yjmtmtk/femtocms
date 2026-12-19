# Private files (design)

Date: 2026-12-19, revised 2026-12-20 (collection ownership replaces entry-derived reach). Status: approved by the owner
in conversation. Target: 0.28.0 (schema 13), not yet published: nothing in 0.28.0 needs compatibility with itself.

## Why

Every media file is public: `<site>/media/<id>/<name>?v=<n>` opens for anyone who has the URL, and it is served
`public, max-age=31536000, immutable`. A private collection keeps its entries from visitors, but not the files in them.
Several of the site's use cases need files that only the people concerned can open:

- recruiting: a CV sent with an application;
- client sharing: quotes and contracts;
- daily reports, minutes, handover: internal documents.

Who may open a file can only be decided where the bytes are (R2, behind the Worker), so an AI or a site cannot
reproduce it. That is the test for adding something to femtocms. The owner also chose that **visitors may attach files
through a form** (a submitter key), because a CV is the most typical private file.

## Intent

A private file is part of one collection, the way its entries are: whoever may read that collection may open the file,
and nobody else (apart from links handed on purpose). Public files do not change at all.

## Goals

- A file can be private: its URL alone opens nothing (404), for anyone.
- People who may read its collection can open it: with a key (a site's server, a custom admin screen) or with a
  time-limited link an AI hands to a person.
- A form's server can upload a file with a submission, safely: private, capped in type and size, never able to touch
  other people's files, and cleaned up when it is never attached.
- The rule is one cheap SQL condition on the media row, with no scan of entries, so every path can use it.
- Nothing about a private file leaks through dedupe, lists, the activity log, public pages or shared caches.

## Non-goals

- Per-file or per-entry access lists. Who may open a file follows who may read its collection.
- One private file serving two collections (see Approaches).
- Image resizing, virus scanning: outside femtocms.
- Private files on public pages. A public collection owns no private files.
- A separate storage area. Private files live in the same R2 bucket; only serving changes.

## Anti-goals (would make this a failure even if it works)

- A private file reachable without a key through any route (media URL, Markdown rewrite, feed, export link, render).
- A form key that learns anything about other people's files (that one exists, its name, its size).
- A file that was served public turned private while copies of it stay valid in caches.
- A second file system beside the current one (sharing, replace, versions, trash stay one mechanism).

## The model

### Public files

Exactly as before 0.28.0: no owning collection, usable in any entry of any collection, open by URL for anyone, deduped
against other public files.

### Private files

- **A private file belongs to exactly one collection**, chosen at upload. That collection is never public: uploading
  into a public collection is refused, and a collection that owns private files cannot be made public.
- **It opens for** a key that can read its collection (staff whose scope includes it or who have no scope; reader keys
  that read it, scoped or not), and for whoever holds a signed link or a preview token for an entry holding it. Keyless
  requests never open it, and a submitter key never does (its upload answer is the id only). The collection must be live:
  while it is in the trash its files open for nobody.
- **An entry may hold a private file only of its own collection.** Anything else is refused exactly like a missing id,
  for every caller, so a caller who may not open a file learns nothing about it. A field default follows the same rule
  (it is checked when an entry is written, as defaults always are).
- **Moving** a private file to another collection is one operation (`PATCH /api/media/<id>` `{ "private": "<collection>" }`),
  for an editor, manager or admin without a scope. It is refused while a live entry of its current collection, or that
  collection's field default, still mentions it (the entry would then hold a file of another collection). The target
  must be live and not public. Use case: a hired applicant's CV moves from `applications` to `staff`: remove it from the
  application (or trash the application), move it, put it into the staff entry.
- **Making it public** (`{ "private": false }`) drops the collection, for good: a public file is never made private
  again (it was served publicly, and copies may sit in caches for a year).

### Who opens what, as SQL

For a media row `m`, the caller may open it when:

| Caller | Condition |
|---|---|
| No key, or a submitter key | `m.collection IS NULL` |
| Any other key without a scope (admin, manager, editor, contributor, reader) | `m.collection IS NULL OR m.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL)` |
| Any other key with a scope | the same, with `AND name IN (SELECT value FROM json_each(<scope>))` |

A preview adds `OR (m.collection = <previewed entry's collection> AND m.id IN (<ids its image and file fields hold>))`.
Entry writes into collection `C` look media up with `m.collection IS NULL OR m.collection = C` instead: whoever writes
into `C` reads `C` (staff) or may only send ids (a submitter, whose answer is `{ id }`).

**The uploader rule is gone, and nobody loses access that matters.** Who may upload a private file into `C`: staff whose
scope includes `C` (they read `C`, so they open it) and submitters (who never open anything, as before). An uploader
whose scope later drops `C`, or whose file moves to a collection outside its scope, stops opening it: that is the point
of a scope. `createdBy` stays for what it already decides (a contributor trashes or deletes for good only its own media).

### Collections

- **Made public:** refused (`conflict`) while any media row, live or in the trash, belongs to it; the hint says to make
  those files public or move them. The update batch carries a guard, so an upload landing in between cannot slip by.
- **Trashed:** its private files close for everyone (the open condition needs a live collection) and every signed link
  to them ends (`link_seq` is bumped in the trash batch). They are part of the collection's trash item, as its entries
  are: not listed on their own.
- **Restored:** its files open again; links made before the trash stay dead.
- **Emptied from the trash:** its private files are deleted for good with it (rows, versions, R2 objects; logged as
  `trash.empty` rows labelled by id). The name is free again afterwards, so no file may outlive its collection.

### Uploads

- `private=<collection>` in the query of every upload form (`POST /api/media` raw body, `{ url }`, `{ base64 }`);
  `"private": "<collection>"` in the body of `POST /api/media/uploads`. The collection must exist, be live, be in the
  caller's scope (else `403` as for any write outside it) and not be public. A `private` key in a `{ url }`/`{ base64 }`
  body, and `private` or `for` on a replace, stay `400`.
- `for=<collection>.<field>` (unchanged: top-level `file` or `image` field; `maxSize`, `accept`, image type checked
  before a byte is stored) also decides where the file belongs: **private to that collection when it is not public,
  public when it is.** `private` given with `for` must name the same collection, or be left out.
- A submitter uploads only a raw body with `for` into a non-public collection of its scope whose field has `maxSize`;
  the file is always private to that collection; the answer is `201 { id }`; each upload is one counted write. It may
  send `private=<the same collection>`, nothing else.
- The row is inserted only while the collection is still live and not public (a guarded `INSERT`), so a collection made
  public or trashed during the upload refuses it and the stored object is deleted.

### Serving, links, previews (unchanged in spirit)

- `GET /media/<id>/<name>` of a private file: with `Authorization: Bearer <key>` that may open it, `Cache-Control:
  private, no-store`; with a valid signed link, `private, max-age=<seconds left>`; otherwise `404`, identical to a missing
  file. Never written to a shared cache. Range, `HEAD`, `ETag`, inline or download as for public files.
- Signed links (`media-links.ts`): `?exp=&sig=` over `media:<id>:<version>:<link_seq>:<exp>` with the preview secret,
  1 hour by default, 7 days at most; a link pins its version; trashing the file, deleting it, or trashing its collection
  ends every link for good. A move keeps them.
- In answers to a key that may open it, a private file's `url` is a 1-hour link, `urlExpiresAt` says when it ends,
  `stableUrl` is `null`. `media url`, MCP `get_media_url`, `POST /api/media/<id>/url` make longer ones (staff only, same
  open rule; no write against a key's limits).
- Markdown links to a private file are rewritten to a link only for a caller who may open it.
- A preview token opens the private files its entry's `image` and `file` fields hold (those can only be of its own
  collection); files of other entries on the same page stay closed.

### Forms, sweep, quotas (unchanged)

`maxSize` on `file` and `image` fields; form uploads marked `form_upload` at upload; the orphan sweep deletes for good
the form uploads no entry, revision or field default mentions after an hour, 20 per run, walking a cursor, after each
submitter upload and on `media prune --apply`; `usage` counts them as `media.orphans`; prune never lists them; a form
upload made public is ordinary media. `femtocms guide form --attachments` shows the whole form.

### Closing the other leaks

- **Dedupe:** only public uploads dedupe, and only against public items.
- **Lists and item routes:** the staff media list, versions, trash list, restore, delete, prune and usage use the same
  condition in their `WHERE`, so `offset`, `hasMore` and `total` stay right. A file the caller may not open is a missing
  id everywhere.
- **Activity log:** a private item's label is its id (file names are personal). Making it public and moving it log the id.
- **Public paths** (lists, feeds, sitemap, server render, embeds) read as a visitor and never see a private file, with
  no code of their own: a public collection holds none.
- **Export / import:** each media item carries `private` (`false` or its collection), `createdBy` and `formUpload`. The
  export holds files of live collections only (those of a trashed collection are in the trash, which export leaves out)
  and drops an entry value naming a file private to another collection, as it drops other dangling values. Import
  refuses a `private` that does not name a non-public collection of the file. Keep an export folder like a password.

## Decisions

Each with why. "Simplest, AI-hard-to-misread" is the tie-breaker throughout.

1. **Storage: one column `media.collection` (TEXT, NULL = public) replaces `media.private`;** `media_uploads.collection`
   likewise; a partial index `media_collection ON media(collection) WHERE collection IS NOT NULL`. Why: one source of
   truth, so "private" and "which collection" can never disagree.
2. **The collection is stored by name, not id.** Why: scopes, the API, MCP, the CLI and export all speak names; names
   never change (only fields can be renamed) and stay taken while the collection is in the trash; the purge that frees
   a name deletes the files with it.
3. **One property, `private`, in every input and output: `false` for a public file, the collection name for a private
   one.** Upload `?private=<collection>`, session `"private": "<collection>"`, `PATCH { "private": false | "<collection>" }`,
   MCP `upload_media private: "<collection>"` and `update_media private: false | "<collection>"`, CLI `--private
   <collection>` (upload, update) and `--public` (update). `true` anywhere is refused with a hint showing the shape. Why:
   `"private": "applications"` reads as "private to applications"; a second `collection` field would sit as `null` on
   every public file and invite an AI to set it; one word, one idea, no second way to say it. JavaScript truthiness
   (`if (m.private)`) still works.
4. **`for` decides where a form-field upload belongs** (private to a non-public collection, public for a public one).
   Why: a CV uploaded for `applications.cv` must not become public because `private` was forgotten; staff and submitters
   follow one rule.
5. **The open rule is one SQL condition on the media row** (table above), built without reading the database. Why: no
   entry scan, no per-collection SQL, no 100-parameter worry; the media list stays one indexed query.
6. **Writes look media up with "public or private to this collection"**, and a miss reads `media not found (missing, in
   the trash, or private to another collection)` for everyone. Why: the refusal is the same whether or not the caller
   may open the file, so it reveals nothing, and it needs no grant for defaults and no submitter special case.
7. **Submitters may again put any public file into their draft** (as in 0.27.1), besides files private to their
   collection. Why: the 0.28.0 draft restriction existed only to stop a self-grant under the old rule; with collection
   ownership a submitter gains nothing by naming an id. The old "Action needed" goes away.
8. **Moving and making public need an editor, manager or admin without a scope** (`canChangeAnyMedia`, the gate of every
   other change to an existing file). Why: one gate for all changes to existing media, one `update_media` tool shape.
   (A scoped editor holding both collections asks a manager; see the open question in the plan's report.)
9. **A move is refused while a live entry of the current collection or its field default mentions the file**
   (`conflict`, naming the entries). Trashed entries do not count, as for moving media to the trash. Why: the invariant
   "an entry holds only its collection's private files" stays true for every live entry without new code on reads.
10. **A collection's private files follow its trash** (close, end links, come back, are purged with it); switching a
    collection to public is refused while it owns any. Why: the same life cycle as its entries; nothing new to list.
11. **No new media-list filter.** Each item shows `private` (its collection), and the CLI list column shows it. Why:
    remove before add; an AI finds a file through the entry that holds it.
12. **A move keeps signed links**; making a file public makes them pointless. Why: a link was handed to a person on
    purpose; the collection's readers changed, not the person.
13. **Upload sessions** carry the collection in `media_uploads.collection`; completion inserts under the same guard.

## What is removed (from the first build of this branch)

- `mediaReach`, `mediaFieldSql`, the per-collection field SQL, the entry `EXISTS` scan and its reader time window, and
  the async `listCollections` read in `media-access.ts`.
- The `write` mode of the open rule (a submitter's "own unused private uploads"), `defaultMediaIds` and the `grant` of
  defaults in `lookups.ts`, `entries.ts` and `batch.ts`; `lookupOpen`.
- `privateMediaWarnings` and the private-file warnings on writes (a public collection cannot hold a private file).
- The uploader rule (`created_by` opening a file) and the import note that relied on it.
- `private=1` / `"private": true` (replaced by the collection name).
- The CHANGELOG "Changed" item and the upgrade note about submitters' drafts.

## Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| A. A `private` mark; readers derived from the live entries that hold the file (built first on this branch) | Files shareable across collections; but every open needs an entry scan with per-collection field SQL, writes need "may open" checks, a grant for defaults, a submitter special case, warnings, hidden-media scans. | Replaced: too complex for what it buys |
| **B. A private file belongs to one collection** | One column and one SQL condition; writes check "public or own collection"; trash and public switch follow the collection. Loses only: one private file cannot serve two collections. | **Chosen** |
| C. Privacy derived from use (private when only private collections use it) | Public between upload and attaching, and the immutable cache makes that leak permanent. | Rejected: unsafe by construction |
| D. Files owned by an entry, uploaded with it | A second file model beside shared media, with its own replace, versions and trash. | Rejected: two systems |

The one loss of B, a file that two collections need: let one collection hold the file and the other a `reference` to
the entry holding it (readers of both see it through the reference only if they read the owning collection), or upload
it twice, once per collection.

## Migration

`0011_v13.sql` (rewritten; 0.28.0 is unpublished, so local test databases made from the earlier draft must be
re-created): `media.collection TEXT`, `media.form_upload INTEGER NOT NULL DEFAULT 0`, `media.link_seq INTEGER NOT NULL
DEFAULT 0`, `media_uploads.collection TEXT`, the partial index, schema 13. Existing media stay public. `maxSize` lives in
the field JSON.

## Docs and guides

- Reference: "Private files" rewritten around the collection; Uploading (`private=<collection>`, `for`); Submitter
  attachments; Collections (`public` switch refused while it owns private files); Trash (a collection's files); Export.
- `guide form --attachments`: the server uploads with `for=applications.cv` only (the file is private to `applications`).
- CHANGELOG 0.28.0 rewritten; upgrade notes re-derived against 0.27.1.

## Left to the builder

- Wording of hints, CLI table columns, MCP descriptions.
- Where the "is this collection a valid private target" check lives, as long as uploads, sessions, `for`, PATCH and
  import share one function.
