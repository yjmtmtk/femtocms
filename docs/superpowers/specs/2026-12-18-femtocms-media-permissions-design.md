# Media permissions by reach, and deleting your own unused upload for good (0.23.2)

Approved by the owner in conversation on 2026-12-18 ("進めてください").

## Why

Permissions were decided per object type at different times (media deletion was set to admin only before the
manager role existed; 0.23.1 moved it to manager). In operation this is awkward: an editor cannot take down an image
they uploaded by mistake, and a contributor cannot remove even their own unused upload. The owner asked for one clean
principle, and for a way to make a mistaken private photo disappear for good without passing through the trash.

## The principle (goes into the reference, before the role table)

A role is how far an operation reaches:

- **contributor**: what no page shows (their own drafts and uploads).
- **editor**: what pages show, through operations that can be undone (publish, unpublish, trash and restore, replace).
- **manager**: what cannot be undone (emptying the trash), and people.
- **admin**: the shape of the site (collections, import, export, webhook, admin keys).

The trash undoes deletes and revisions undo edits; that is why editors may do everything that is undoable. Media is
reachable by URL as soon as it is uploaded, so "what no page shows" means not shown on any page, not secret.

Everything else in the current table already follows this. Only media is moved.

## Media rules after this change

| Operation | contributor | editor | manager | admin |
|---|---|---|---|---|
| Upload | yes | yes | yes | yes |
| Move to the trash, restore from the trash | own and unused only | yes | yes | yes |
| `force` (trash media an entry uses) | no | yes | yes | yes |
| Prune (find unused, move to the trash) | no | yes | yes | yes |
| Replace, restore a version, change alt | no | yes | yes | yes |
| Delete for good (`permanent`) | own and unused, everywhere | same | same | same |
| Empty the trash | no | no | yes | yes |
| Restore a collection from the trash | no | no | no | yes |

- **Own** means the media's uploader is the caller's user (whichever of their keys). Media with no recorded uploader
  (older media, imported media) belongs to nobody, like a draft with no creator: only editor and above trash or
  restore it, and nobody can delete it for good except by emptying the trash.
- **Unused**, for a contributor's trash and restore: no live entry (not in the trash) uses it, the same check
  `delete_media` makes today without `force`. Restore checks it again at that moment, so a contributor can never bring
  back an image onto a page (the hole: an editor force-trashes a contributor's image that a published entry uses; the
  contributor must not be able to restore it).
- A batch is all or nothing as today: one id the caller may not move stops all, and the error names those ids.

## Delete for good

- HTTP `POST /api/media/delete` `{ ids, permanent: true }`; MCP `delete_media` with `permanent: true`; CLI
  `media delete --permanent`. Answers `{ deleted: [...] }` (not `trashed`).
- Any staff role. Every id must be the caller's own upload and unused **everywhere**: no entry, live or in the trash,
  and no kept revision mentions it (the same scan `media prune` uses). Ids may be live or already in the trash.
- `permanent` with `force` is a validation error. Ids that are not the caller's, or are used, stop all (forbidden /
  conflict naming them), nothing is deleted.
- Deletes the media row, every `media_versions` row and every R2 object of it (the same code path as emptying the
  trash), and any unfinished upload session that targets it.
- Activity: one row per item, action `media.delete`, with **no label** (no file name). Earlier rows (a `media.trash`
  or `media.replace` of the same item) keep theirs; the reference says so.
- Plain deletes still go to the trash. Only the explicit flag skips it. This is the one exception to "there is no way
  to delete a single item for good"; it is limited to the uploader's own unused media, so a mistake loses only a file
  its uploader still has.

## Storage of the uploader

`media_versions.created_by` exists, but old versions are pruned, so version 1 is not reliable. Add
`media.created_by` (migration `0009_v11.sql`, schema 11), backfilled from the version-1 row where it still exists
(else NULL), and set on every new upload (single, base64, URL, large-upload finish). Dedup (same bytes return the
existing item) keeps the original uploader. Import leaves it NULL.

## MCP

- `delete_media` for every staff role, with `permanent`; its description states the rules per role. `force` refused
  for a contributor by the core.
- `prune_media` for editor and above.
- `restore_from_trash` description and id description per role: contributor "entry or your own unused media",
  editor/manager "entry or media", admin all.
- Instructions per role updated (can / cannot lists, notes); snapshots updated.

## Docs

Reference: the principle (4 lines) before the role table; table rows; media deletion section; trash section (the
exception); activity actions (`media.delete`); MCP tool table; CLI table. CHANGELOG under 0.23.2.

## Out of scope

Revisions-aware check for ordinary trash (unchanged: undoable). Scrubbing earlier activity labels.
