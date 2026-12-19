# Private files (design)

Date: 2026-12-19, revised 2026-12-20 (collection ownership replaces entry-derived reach; copy replaces move; media
rights follow the owning collection). Status: approved by the owner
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
- One private file serving two collections: that is two files, made with a copy (see Copying).
- Moving a file between collections (see Approaches): copy it, then delete the old one.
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
- **A file never changes collection.** To put its bytes in another collection, or to make a public file private,
  **copy** it (below).
- **Making it public** (`PATCH /api/media/<id>` `{ "private": false }`) drops the collection, for good: a public file
  is never made private again (it was served publicly, and copies may sit in caches for a year). `PATCH` takes no other
  value of `private`; anything else is refused with a hint that names copy.

### Copying

- `POST /api/media/<id>/copy` with `{ "private": false | "<collection>" }` (required; the same meaning as an upload's
  `private`; `true` is refused as everywhere). Answer `201` with the new media object. CLI `femtocms media copy <id>
  --private <collection> | --public` (exactly one). MCP `copy_media { id, private }`.
- The copy is a new item: a new id and URL; the source is untouched. It holds the source's current version only (bytes,
  `filename`, `mimeType`, `alt`); `createdBy` is the caller, `form_upload` is 0, it starts at version 1, and it never
  dedupes.
- **Who may:** a caller who may open the source and may upload into the target: a private target must be a live,
  non-public collection in the caller's scope (the upload rule, with the same guarded insert against a concurrent switch
  to public or the trash); a public target needs whoever may upload public media, and for a private source also the
  rights of making it public in place (an editor's rights on the file: an editor, manager or admin without a scope, or
  an editor limited to some collections that include the file's collection), else `403 forbidden` with a hint to copy
  it into another collection (owner's decision, 2026-12-20: a copy must not be a way around making public). So a
  contributor may copy a private file it opens into another collection it may upload into, not into public media. A
  submitter may not copy. A source the caller may not open answers exactly like a missing id.
- **The bytes never leave Cloudflare:** the Worker reads the source object from R2 and writes the new one, streamed
  through a fixed-length pipe (no byte passes through JS); a large file goes in parts (an R2 multipart upload fed by
  ranged reads), so no single write meets R2's limit on one put. This is the reason copy exists: re-uploading a large
  file through a client is slow.
- One counted write against a key's write limit; logged as `media.copy` (the new item, labelled as any media row, with
  the source id).
- Uses: one file serving two collections (copy it into the second); hiding a file that was public (copy it private,
  put the copy into the entries, delete the old one for good); a hired applicant's CV (copy it from `applications` to
  `staff`, then delete or keep the original as the application requires).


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
whose scope later drops `C`, or stops opening it: that is the point
of a scope. `createdBy` stays for what it already decides (a contributor trashes or deletes for good only its own media).

### What a caller may do with a private file

A private file follows **the caller's role in its owning collection**, for every action on it: open, replace,
alt text, make public, trash and restore, delete, versions. Copying it into another collection needs only opening it
(plus the upload rule on the target, see Copying); copying it into public media needs the rights of making it public,
so a copy is no way around them. Media is shared across collections, so today an
editor limited to some collections gets only a contributor's rights on media (it could break a page outside its scope).
A file private to `C` is shown only in `C`, so that reason does not hold for it: an editor limited to some collections
that include `C` acts as an editor for `C`'s private files, including files someone else uploaded (a manager or admin
is never limited to some collections). A file private to a collection
outside the scope reads as a missing id (the open rule already says so). Public media keeps today's gate: a scoped
editor has a contributor's rights on it.

### Collections

- **Made public:** refused (`conflict`) while any media row, live or in the trash, belongs to it; the hint says to make
  those files public, or copy them elsewhere and delete them. The update batch carries a guard, so an upload landing in between cannot slip by.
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
  ends every link for good.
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
- **Lists and item routes:** the staff media list, versions, trash list, restore, delete and prune use the same
  condition in their `WHERE`, so `offset`, `hasMore` and `total` stay right; `usage` has counts only and counts a
  trashed collection's files as trashed. A file the caller may not open is a missing
  id everywhere.
- **Activity log:** a private item's label is its id (file names are personal). Making it public logs the id; a copy
  logs `media.copy` on the new item, labelled the same way.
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
   one.** Upload `?private=<collection>`, session `"private": "<collection>"`, copy `{ "private": false | "<collection>" }`,
   `PATCH { "private": false }`, MCP `upload_media` / `copy_media private` and `update_media private: false`, CLI
   `--private <collection>` (upload, copy) and `--public` (copy, update). `true` anywhere is refused with a hint showing the shape. Why:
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
8. **What a caller may do with a private file follows its role in the owning collection** (owner's decision): for a
   file private to `C`, an editor, manager or admin without a scope, or an editor limited to some collections that
   include `C`, has an editor's (or manager's) media rights on it; for public media the gate stays `canChangeAnyMedia`
   (an editor limited to some collections has contributor rights). Making a file public, replacing it, its alt text,
   trash, restore and versions all use this one test; copying it into another collection needs only opening it (plus the
   upload rule on the target), and copying it into public media needs this test too (see Copying).
   Why: "files follow their collection's rules" must hold for permissions too; the reason scoped editors lose media
   rights (a shared file shows in collections outside their scope) does not apply to a file only its collection shows.
9. **No move; a copy inside R2 instead** (owner's decision). A file keeps its collection for life; `copy` makes a new
   item in another collection (or public), and `delete` removes the old one when it must go. Why: copy + delete covers
   every use of a move without a special rule for files still held by entries, and the id and URL a move would keep
   are worth little for a private file (its URL is a link that ends anyway). Copy exists, rather than "download and
   upload again", because the bytes stay inside Cloudflare: a large file copies without crossing a client's network.
10. **A collection's private files follow its trash** (close, end links, come back, are purged with it); switching a
    collection to public is refused while it owns any. Why: the same life cycle as its entries; nothing new to list.
11. **No new media-list filter.** Each item shows `private` (its collection), and the CLI list column shows it. Why:
    remove before add; an AI finds a file through the entry that holds it.
12. **Upload sessions** carry the collection in `media_uploads.collection`; completion inserts under the same guard.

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
| E. Move (`PATCH { private: "<other collection>" }`, keeping id and URL) | Needs a rule of its own: refused while a live entry of the old collection still holds the file, so a hire takes remove → move → attach. Keeps the id and URL, which give little for a private file (its URL is a link that ends). | Dropped by the owner: copy + delete covers it with no in-use rule |

The one loss of B, a file that two collections need: copy it (one item per collection, the bytes copied inside R2), or
let one collection hold the file and the other a `reference` to the entry holding it (readers see it through the
reference only if they read the owning collection).

## Migration

`0011_v13.sql` (rewritten; 0.28.0 is unpublished, so local test databases made from the earlier draft must be
re-created): `media.collection TEXT`, `media.form_upload INTEGER NOT NULL DEFAULT 0`, `media.link_seq INTEGER NOT NULL
DEFAULT 0`, `media_uploads.collection TEXT`, the partial index, schema 13. Existing media stay public. `maxSize` lives in
the field JSON.

## Docs and guides

- Reference: "Private files" rewritten around the collection; Uploading (`private=<collection>`, `for`); Copying
  (two collections, hiding a file that was public); Submitter attachments; Collections (`public` switch refused while it owns private files); Trash (a collection's files); Export.
- `guide form --attachments`: the server uploads with `for=applications.cv` only (the file is private to `applications`).
- CHANGELOG 0.28.0 rewritten; upgrade notes re-derived against 0.27.1.

## Left to the builder

- Wording of hints, CLI table columns, MCP descriptions.
- Where the "is this collection a valid private target" check lives, as long as uploads, sessions, `for`, copy and
  import share one function.
