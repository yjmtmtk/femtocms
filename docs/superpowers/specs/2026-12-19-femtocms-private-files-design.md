# Private files (design)

Date: 2026-12-19. Status: approved in conversation; builder check done (answers folded in, previews decided by the owner). Target: 0.28.0 (schema 13).

## Why

Every media file is public: `<site>/media/<id>/<name>?v=<n>` opens for anyone who has the URL, and it is served
`public, max-age=31536000, immutable`. A private collection keeps its entries from visitors, but not the files in them.
Several of the site's use cases need files that only the people concerned can open:

- recruiting: a CV sent with an application (today the article says "send a link");
- client sharing: quotes and contracts for one client;
- daily reports, minutes, handover: internal documents.

The decision of who may open a file can only be made where the bytes are (R2, behind the Worker), so an AI or a site
cannot reproduce it. That is the test for adding something to femtocms.

The owner also chose that **visitors may attach files through a form** (a submitter key), because a CV is the most
typical private file.

## Goals

- A file can be private: its URL alone opens nothing (404), for anyone.
- People who may see it can: through a key (a site's server, a custom admin screen) or a time-limited link an AI hands
  to a person.
- A form's server can upload a file with a submission, safely: private, capped in type and size, never able to touch
  other people's files, and cleaned up when it is never attached.
- Nothing about a private file leaks through the other paths: dedupe, file names in lists and in the activity log,
  shared caches.

## Non-goals

- Per-file access lists. Who may open a file follows who may read the entries that use it.
- Image resizing, virus scanning: outside femtocms (the site's server can do them before uploading).
- Private files on public pages. A page for visitors shows public files only.
- A separate storage area. Private files live in the same R2 bucket; only serving changes.

## Anti-goals (would make this a failure even if it works)

- A private file reachable without a key through any route (media URL, Markdown rewrite, feed, export link, render).
- A form key that learns anything about other people's files (that one exists, its name, its size).
- A file that was served public turned "private" while copies of it stay valid in caches (the flag would lie).
- A second file system beside the current one (sharing, replace, versions, trash must stay one mechanism).

## Constraints

- Public media URLs are immutable for a year: **privacy is decided at upload and can only go from private to public**,
  never back.
- Media is shared across collections; usage is found by scanning entries (`media-usage.ts`). Staff rights over media
  already follow the uploader and the caller's reach (0.23.2).
- Submitters create drafts only and read nothing a visitor cannot (0.25.0). They cannot connect to MCP.
- Workers Free CPU (10 ms) applies to every media read; checks must be one indexed query, not a scan per request.
- Philosophy: very small; refuse rather than silently ignore; the owner decides what goes public.

## Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| **A. A `private` mark on the file, set at upload** | One flag on the existing media model; sharing, replace, versions and trash unchanged. Readers follow the entries that use the file. | **Chosen** |
| B. Privacy derived from use (private when only private collections use it) | Public between upload and attaching, and the immutable cache makes that leak permanent; privacy flips as entries move. | Rejected: unsafe by construction |
| C. Files owned by an entry, uploaded with it | Natural for forms (one request), but a second file model beside shared media, with its own replace, versions and trash. | Rejected: two systems, against "very small" |

## Design

### The mark

- `media.private` (integer 0/1, default 0), schema 13. The media object gains `private: true|false`.
- Set at upload: `private=1` on `POST /api/media` (raw body, `{ url }`, `{ base64 }`) and on upload sessions; CLI
  `media upload --private`; MCP `upload_media` `private: true`.
- **Private → public:** `PATCH /api/media/<id>` `{ "private": false }`, CLI `media update <id> --public`, MCP
  `update_media`. Only callers who may change any media (`canChangeAnyMedia`: an unscoped editor, manager or admin),
  because making something public is the owner's kind of decision. Logged (`media.update`, detail `{ "public": true }`).
- **Public → private:** refused, `validation_failed` on `private`, hint: the file was already served publicly; upload
  it again as private and trash this one.
- A replace keeps the item's mark. The mark is per item, not per version.

### Who can open a private file

Visitors (no key) and submitters never. Another key can when:

1. **its user reads, as staff or as a reader, a live entry (not in the trash) whose `image` or `file` field holds the
   file.** Only those field values count: not Markdown mentions, not revisions, not trashed entries. Entries the key
   reads only as a visitor (a public collection outside its scope) do not count; `roleIn(ctx, collection)` must not be
   `"public"`; or
2. its user uploaded the file (`media.created_by`); or
3. its user is unscoped staff (contributor, editor, manager, admin without a scope), who reads every entry anyway.

So the check matters for scoped users and reader keys. Anyone else gets the same answer as for a file that does not
exist: `404` on the media URL, absent from lists, `not_found` on `GET /api/media/<id>`.

**Putting a private file into an entry** (any write: create, update, batch, single PUT, revision restore) is allowed
only to a caller who may open it; anyone else gets the same `validation_failed` as for a missing file. This check sits
in the one place that already resolves `image`/`file` values for every write path (the write plan's media lookups), so
a scoped writer who learns an id cannot grant itself access by writing it into an entry. A submitter may put only
private media it uploaded itself that no entry uses yet (the field's `accept` and `maxSize` apply as for anyone).
Import is admin-only and restores what was exported, unchecked.

**Cost.** No new table. Callers under rule 3 skip the check. For the others it is one query: the media row, then
`EXISTS` over live entries of the caller's readable collections whose field values hold the id (the same JSON test the
usage scan uses, limited by `collection_id`). `GET /api/media` for such callers puts the same condition in its `WHERE`,
so `offset`, `hasMore` and `total` stay right. Fine for thousands of entries per collection; measure in acceptance.

**Every staff path follows the same rule:** the media list and item, versions (`GET /api/media/<id>/versions`), the
trash list and restore, `media prune` and usage lists, and the errors that name media or the entries using it. A
private item the caller may not open is absent from all of them, and named by id only where it must appear (the
activity log).

### Serving

- `GET /media/<id>/<name>` of a private file:
  - with `Authorization: Bearer <key>` passing the rule above (the key is checked as on `/api`: active, not expired;
    reads count against no limit; public media skip all of this): the bytes, with the same Range, `HEAD`, `ETag` and
    inline/download behaviour as public media, but `Cache-Control: private, no-store`;
  - with a valid signature (below): the same, `Cache-Control: private, max-age=<seconds left>`;
  - otherwise `404`, identical to a missing file (no `401`, so existence is not revealed).
- Never written to the Cache API or any shared cache.

### Time-limited links

- `?exp=<unix seconds>&sig=<base64url HMAC>` on the media path, signed with the site's preview secret over
  `media:<id>:<version>:<exp>` (the version the link opens; the bare path signs the current version at signing time).
- Default lifetime 1 hour, at most 7 days. Trashing or deleting the file ends every link to it. Whether a new current
  version ends links signed for the old one is left to the builder (below).
- In API answers to a key that may open the file, a private media object's `url` is such a link (1 hour) and
  `urlExpiresAt` says when it ends; `stableUrl` is `null` (a stable private link would be a bearer link without end).
  To a key that may not open it, the field reads as if the file were missing (`null`, or left out of a `multiple`
  list). A reader key on a site's server (a client portal) gets the links this way; readers get no new media routes.
- Longer links on request: CLI `media url <id> [--expires 7d]`, MCP `get_media_url { id, expires? }`,
  HTTP `POST /api/media/<id>/url { expires? }`. Same rule for who may ask.
- Markdown: `/media/<id>` links in a private entry, rendered with `html=1` for a key that may open the file, are
  rewritten to a 1-hour link. For anyone else they are left as written (they lead to 404).

### Previews

A valid preview token (`/preview/<token>`, a page with `?preview=`, `POST /api/render` with `preview`) opens the
private files in the `image`/`file` fields of the entry it previews: their `url` is a 1-hour link, as for a key that
may open them. Decided by the owner: a preview link is handed on purpose to someone who should see the draft, so it
shows the draft's attachments too (a quote with its PDF). Files of other entries on the same page stay closed.

### Forms (submitter uploads)

- A submitter may upload only:
  - as a raw body (`POST /api/media?filename=…`), not `{ url }`, not `{ base64 }`, not an upload session;
  - naming the field it is for: `for=<collection>.<field>`, a `file` or `image` field of a collection in its scope;
  - when that field has **`maxSize`** (new field option, bytes, on `file` and `image`, any role): without one the upload
    is `403`, hint: set `maxSize` on the field so a form cannot fill the storage. `accept` applies too. A body over
    `maxSize` is refused before it is stored (`Content-Length` first, then the streamed count).
- The file is always private, whatever is sent. Dedupe never applies. The answer is `201 { id }` only (no URL, no name
  echo, no `existing`).
- Each upload counts as one write against the key's limits (so `5/minute, 100/day` with `maxSize` 10 MB bounds a day
  at 1 GB, and the orphan sweep keeps far less than that).
- In the entry it then creates, a submitter may put only private media it uploaded itself that no entry uses yet. `for`
  is checked at upload and not stored; the field the file lands in checks `accept` and `maxSize` again. Anything else
  is `validation_failed` on that field, worded as for a missing file (no hint that it exists).
- **Orphan sweep:** private media uploaded by a submitter that no entry uses and that is older than 1 hour is deleted
  for good (rows, versions, R2 objects). The sweep runs, bounded (e.g. 20 items), on each submitter upload and on
  `media prune`; `usage` counts what waits.
- `maxSize` also works for staff uploads into a field when `for` is given, and is checked on every write that puts
  media into the field (a staff member attaching an oversized file gets `validation_failed`).

### Closing the other leaks

- **Dedupe:** only public uploads dedupe, and only against public items. Private uploads always make a new item.
- **Lists:** `GET /api/media`, MCP `list_media`, `media list` show private items only to callers who may open them.
- **Activity log:** a private item's label is its id (file names are personal: "山田花子_履歴書.pdf"). Making it public
  logs the id too; later rows use the name.
- **Warnings:** a write that puts a private file into a public collection gets a `warnings` entry naming the field path
  (visitors will not see it; make the file public if it belongs on the page), like references the public cannot see.
- **Feeds, sitemap, server render, embed:** public paths never show private files (they read as visitors). Covered by
  tests, not new code, unless a test finds a hole.
- **Export / import / deploy copy:** the mark travels in `data.json`; import restores it. An export folder holds
  private files: the docs say to keep it like a password.

### Migration

`0011_v13.sql`: `ALTER TABLE media ADD COLUMN private INTEGER NOT NULL DEFAULT 0`, schema 13. Existing media stay
public. `maxSize` lives in the collection's field JSON (no column).

### Docs and guides

- Reference: "Media and files" gains "Private files" (the mark, who can open, links, the one-way rule); "Submitter"
  and `guide form` gain attachments (field with `accept` and `maxSize`, the two-step upload then create, the sweep).
- `guide form` server sample: upload the CV with `for=applications.cv`, then create the draft with its id.
- The recruitment use-case article on femtocms.yjm.app can drop "send a link" after release.
- CHANGELOG with Action needed only if something existing changes (it should not: all additions).

## Left to the builder

- Stable links after a replace: whether a 1-hour link signed for version 3 should keep working once version 4 is
  current (simplest: sign the version; a link opens exactly what it was made for).
- The exact sweep batch size and where else it runs.
- How the per-request read check is written (one indexed query over the usage scan for scoped callers only).
- Wording of hints, CLI table columns, MCP descriptions.
- Whether `usage` reports private bytes separately.
