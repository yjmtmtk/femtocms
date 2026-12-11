# femtocms: scheduled publishing (short design)

Date: 2026-12-11. Approved in conversation; short design for a small change.

## Intent

An editor (usually an AI) publishes an entry with a `publishedAt` in the future. Until that time the
entry must not be visible to anyone outside the team: not on the website, not through the public
API, not with a `reader` key. When the time passes it appears by itself, with no further action.

Today `publishedAt` can already be set to a future value, but a published entry is visible at once:
visibility is decided by `status = 'published'` alone.

## Goals

- Outside visibility = `status = 'published' AND published_at <= now`, on every read path that
  applies outside visibility today:
  - single read (`canRead` in `worker/src/core/entries.ts`, used by get, slug get, singles, and
    reference expansion in `present.ts`),
  - list (`buildListQuery` in `worker/src/core/query.ts`), including `total`,
  - the `after` / `before` cursor lookup (`cursorLookup`), so a scheduled entry cannot be used to
    learn its position.
- Scheduling from every surface, as an optional `publishedAt` on the publish operation:
  - core: `publishEntry(ctx, collection, idOrSlug, opts?: { publishedAt?: string })`,
  - HTTP: `POST /api/<c>/<id>/publish` with optional JSON body `{ "publishedAt": "<ISO 8601>" }`
    (no body or `{}` keeps today's behaviour),
  - MCP: `publish_entry` gains optional `publishedAt`,
  - CLI: `entries publish <collection> <id> --at <datetime>`.
  The value is validated like any `publishedAt` (ISO 8601; stored via `toISOString()`, so UTC
  strings compare correctly as text). A past value is allowed (back-dating, as today).
- Short docs: reference (entries section and CLI table) and the MCP instructions for roles that
  can publish: one line each on how to schedule, and that `filter[publishedAt][gt]=<now>` with a
  staff key lists what is scheduled.

## Non-goals

- No new status, no `scheduled` list filter, no cron trigger.
- No action at the scheduled moment (no rebuild of static sites, no notification). A static site
  rebuilds on its own schedule or the publishing AI triggers it.
- No change for contributor, editor and admin reads: they keep seeing everything, including
  scheduled entries, and `status=published` for them still includes scheduled ones.

## Behaviour details (builder's calls written down)

- `publishEntry` without `publishedAt`: unchanged (`row.published_at ?? now`). With it: that value
  replaces `published_at`. So "publish now" for a scheduled entry is `--at <now>` (or update
  `publishedAt` then publish).
- A contributor may already put a future `publishedAt` on their draft; when an editor publishes it
  without `--at`, the stored date is kept, so it becomes scheduled. This is intended.
- Preview URLs (`allowDraft`) keep showing scheduled entries.
- The public cache is `max-age=60`, so a scheduled entry may appear up to a minute late. Accepted.
- Media of a scheduled entry are served by URL as they are today for drafts (media are not tied to
  entry visibility). Unchanged.
- `media prune` / `usage`: a scheduled entry is not trashed, so its media count as in use. Unchanged.
- "now" is `ctx.now()` (so tests can control it), passed as an ISO string bind.

## Approaches considered

1. **Decide at read time** (chosen): the visibility rule gains the time condition. No new state,
   nothing runs at the scheduled moment, appears automatically.
2. A `scheduled` status flipped by a Cron Trigger: more moving parts (cron in the deploy config,
   a job, failure modes); its only gain is acting at the exact moment, which femtocms has no use for.
3. Hiding in embed.js: the API would still return the entry, so nothing is really hidden.

## Tests that must exist

- Public and `reader`: a published entry with a future `publishedAt` is 404 by id and by slug,
  absent from the list and from `total`, refused as an `after`/`before` cursor, and comes back as
  `null` when expanded through a reference; once `ctx.now()` passes the time, it is visible on all
  of these.
- Staff: sees the scheduled entry in lists (default `published` and `all`) and by id.
- Publish with `publishedAt` on HTTP, MCP and CLI stores the value; without it, behaviour is as today.
- Preview of a scheduled entry works.
