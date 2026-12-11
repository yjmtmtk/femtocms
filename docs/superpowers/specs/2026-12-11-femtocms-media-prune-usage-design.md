# femtocms: prune unused media, and a usage report

Date: 2026-12-11. Status: approved by the owner in conversation; this document writes it down.

## Why

Images stay in R2 when no entry uses them any more: an AI attaches a different photo, an entry is rewritten, a
test upload is never used. Nothing finds them, so storage only grows, and the owner cannot see how much the site
uses at all. The owner wants a way to clear out media that nothing uses, and a quick way to see the size of the
database, the media and the trash.

## Goals

- Find media that no entry uses, and move it to the trash in one call. R2 frees the space when an admin empties
  the trash, as today.
- Count a media item as used when its id appears anywhere in an entry: an image field, an image inside a list
  field, or a link in a Markdown body (`![](https://.../media/m_xxxxxxxxxxxx/a.png)`).
- An option to also treat media as unused when only entries in the trash use it.
- One command that reports the size of D1 and of the media, and how much of the media is unused or in the trash.
- Available from the CLI, MCP and the HTTP API, like everything else.

## Non-goals

- Deleting from R2 directly. Pruning only moves media to the trash; emptying the trash stays the one permanent
  delete, admin only, confirmed with the site name.
- Seeing uses outside femtocms. A website that writes a media URL straight into its HTML is invisible to the CMS;
  that media counts as unused. The default list-first step (below) is how a person catches it.
- Counting revisions as uses. Old revisions keep up to ~25 versions per entry, so counting them would keep almost
  every image forever. Restoring a revision whose media is gone already fails with a clear hint
  ("restore them from the trash first"), so nothing breaks silently.
- Finding R2 objects that have no media row. Not seen in practice; out of scope.
- Scheduled or automatic pruning.

## Anti-goals

- Moving an image to the trash while an AI is in the middle of using it (uploaded, entry not yet created).
- A prune that runs by surprise: the first call must show what would happen.

## Approaches considered

1. **The Worker decides (chosen).** The Worker looks for each media id in the stored entry data and returns or
   trashes the media no entry mentions. One rule, the same for every client, no data leaves the server.
2. **The client decides from an export.** An AI or the CLI exports the site and compares locally. Rejected: it
   pulls the whole site down every time, and each AI would apply its own rule.

## Design

### "In use"

A live media item (not in the trash) is **in use** when its id (`m_` + 12 characters) appears in the `data` of an
entry. The check is a plain substring search of the entry's stored JSON, which covers image fields, image fields
inside lists, and media URLs in Markdown or text fields, from any origin.

Which entries count:

- Entries that are not in the trash and whose collection is not in the trash: always.
- Entries in the trash, or in a collection in the trash: count by default (restoring the entry must not lose its
  photo). With `ignoreTrashed`, they do not count.
- Revisions: never.

A live media item that is not in use is **unused**. A media item uploaded less than 24 hours ago is never a prune
candidate, used or not ("recent"), so an AI that uploads first and creates the entry next is never cut off.

### `media prune` / `prune_media` / `POST /api/media/prune`

- Admin only (moving media to the trash is admin only today).
- Input: `apply` (default false), `ignoreTrashed` (default false).
- Without `apply`: changes nothing and returns the candidates: unused media older than 24 hours.
- With `apply`: checks again at that moment and moves what is unused then to the trash, which can differ from the
  earlier list (a file used in between is skipped; one that became unused or crossed 24 hours is included). It returns
  what actually moved. The check and the move happen in one statement, so media that an entry starts using in between
  is not moved.
- Response: `{ applied, items: [{ id, filename, size, createdAt }], count, bytes }`.
- CLI: `femtocms media prune [--apply] [--ignore-trashed]`. Without `--apply` it prints the list, the total, and
  the line to run next (`femtocms media prune --apply`). With `--apply` it prints what moved and how to undo
  (`trash restore <id>`) or free the space (`trash empty`, which permanently deletes everything in the trash).
- MCP: `prune_media` with `apply` and `ignoreTrashed`, registered for admins only. Its description says to show the
  list to the human and apply only after they agree, and that media used directly in a website's HTML looks
  unused.

### `usage` / `get_usage` / `GET /api/usage`

- Contributor, editor and admin (the same roles that can list media and the trash).
- Response:

```json
{
  "database": { "bytes": 114688 },
  "media": {
    "count": 12, "bytes": 8800000,
    "inUse":   { "count": 10, "bytes": 6400000 },
    "unused":  { "count": 1,  "bytes": 2100000 },
    "recent":  { "count": 0,  "bytes": 0 },
    "trashed": { "count": 1,  "bytes": 300000 }
  },
  "entries": { "count": 6, "drafts": 1, "trashed": 0, "revisions": 23 }
}
```

- `database.bytes` is the D1 database size the Worker gets back from D1 with every query (the result's
  `meta.size_after`). If the platform does not report it, it is `null`.
- Media sizes are the stored `size` of each media row, not a recount of R2.
- `media.count`/`bytes` cover live and trashed media; `inUse`, `unused` and `recent` split the live ones with the
  default rule (trashed entries count as uses), so `unused` is exactly what `media prune` would list.
- CLI: `femtocms usage` prints a short table with human sizes and the free-tier limits (D1 500 MB, R2 10 GB) next
  to them; `--json` prints the response.

### Documentation

- reference: the two commands in the CLI table, the MCP tool lists, the HTTP API list, and one paragraph in the
  media/trash section: what "in use" means, the 24-hour rule, revisions and website HTML not counted.
- MCP admin instructions: one line on `prune_media` (list first, apply after the human agrees).

## Left to the builder

- How the "in use" check is written (one SQL statement with `instr`, or reading entry data in the Worker), as
  long as list and apply use the same rule and apply re-checks at the moment it moves.
- Human size formatting in the CLI.
- Exact wording of descriptions, hints and CLI lines.
