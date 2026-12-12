# femtocms 0.8.0: feeds, rebuild webhook, expiring entries, unique values

Status: approved direction ("1〜4まですべて行って", 2026-12-13). The calls below are the implementer's defaults; deviations go in the ledger as rulings.

## Intent

Four small additions that each widen what femtocms is good for without adding a UI or a heavy mechanism:

1. **RSS feed** so blogs and news can be subscribed to and piped into readers, Slack and the like.
2. **Rebuild webhook** so a static site (Astro, Eleventy, Next export, Cloudflare Pages, Netlify, Vercel) can rebuild when the public content changes. This is the bridge to static, indexable article pages; the embed stays as is.
3. **Expiring entries** (`unpublishAt`): a published entry hides itself at a set time (campaigns, "closed today" notices). The mirror of scheduled publishing.
4. **`unique` field option**: hard rule "no two entries share this value" (SKU, code), next to `pattern`.

Anti-goals: no admin UI, no new roles, no per-collection webhook config, no queue, no signing scheme, no change to how the embed renders.

## Database: schema 4, upgraded in place

- New migration `worker/migrations/0002_v4.sql`:
  - `ALTER TABLE entries ADD COLUMN unpublish_at TEXT;`
  - `ALTER TABLE entry_revisions ADD COLUMN unpublish_at TEXT;`
  - `ALTER TABLE collections ADD COLUMN href TEXT;`
  - `UPDATE settings SET value = '4' WHERE key = 'schema_version';`
- `0001_init.sql` stays as it is (sets 3). A new database applies 0001 then 0002 and ends at 4.
- `SCHEMA_VERSION = 4`. `schemaState` gains an upgradable case: a database at version 3 (made by 0.6.x/0.7.x) is brought up to date by applying the pending migrations (D1 records 0001 as applied, so only 0002 runs), locally and on Cloudflare. Older than 3 stays "mismatch" (export/import), newer stays "newer". Update the comment that says the constant equals 0001.
- docs/reference.md "Schema version": this release is 4; a 0.6/0.7 site is upgraded in place by `dev`, `deploy` and `upgrade`.

## 1. RSS feed

- Route: `GET /feed/<collection>` (top level, no auth, like `/embed.js`). RSS 2.0, `Content-Type: application/rss+xml; charset=utf-8`, the same public cache headers as public API reads (`public, max-age=60`, ETag).
- Only a `list` collection with `public: true`. Anything else (unknown, private, single, trashed) is 404 with a plain-text message.
- Items: the 20 newest published entries the public can see (same visibility as the public list: published, `publishedAt <= now`, not expired).
  - `title`: the `title` field when it is a non-empty string, else the first `text` field with a non-empty value, else the slug, else the id.
  - `description`: the CMS-rendered HTML of the first markdown field (already sanitized), escaped as XML text; omitted when there is none.
  - `pubDate`: `publishedAt` in RFC 822. `guid isPermaLink="false"`: the entry id.
  - `link`: from the collection's `href` template (below) when set; omitted otherwise.
- Channel: `title` = label or name, `description` = collection description (or the label), `link` = the origin of `href` when set, else the femtocms origin; `atom:link rel="self"` to the feed URL; `lastBuildDate` omitted (keeps ETag stable).
- **Collection `href`** (new optional collection property, stored in `collections.href`): an absolute `http(s)` URL template for an entry's page on the user's site, e.g. `https://example.com/news/{slug}` or `https://example.com/news.html?slug={slug}`. Same placeholder rules as the embed's `data-href` (`{slug}` falls back to the id, `{id}`, any top-level field name; values URL-encoded). Validated on create/update (absolute http(s), at most 500 chars). Settable from MCP `create_collection`/`update_collection`, HTTP and CLI definition files; returned by `get_collection`; exported/imported with the collection. Description for AI: "Where an entry's page lives on your site; used for feed links."
- Discovery: the reference shows `<link rel="alternate" type="application/rss+xml" href="https://<site>/feed/news">`.

## 2. Rebuild webhook

- One site-wide URL, stored in `settings` (`webhook_url`). Admin only, **not** in MCP (outward-facing; same reasoning as keys): HTTP `GET /api/webhook` → `{ url, lastSentAt, lastStatus, lastError }`, `PUT /api/webhook` `{ url }` (absolute `https`, at most 500 chars), `DELETE /api/webhook`. CLI `femtocms webhook` (show), `femtocms webhook <url>` (set), `femtocms webhook --clear`. Not exported (it is site config, and deploy must not carry a local URL to production).
- **Detection without touching write paths:** a Cron Trigger runs every minute (`* * * * *`). It computes a *public fingerprint* — from the entries the public can see right now (published, `publishedAt <= now`, not expired, not trashed, collection not trashed and public) and the live collections: entry count, max entry `updated_at`, collection count, max collection `updated_at`. If a webhook is set and the fingerprint differs from the stored `webhook_fingerprint`, it POSTs. This one rule covers publish, unpublish, edits of published entries, trash/restore, scheduled publish time arriving and `unpublishAt` passing, and coalesces a burst of edits into one call. Media-only changes (alt text) are not detected; document it.
- Delivery: `POST <url>` with `Content-Type: application/json`, `User-Agent: femtocms/<version>`, body `{ "site": <site name>, "event": "content_changed", "at": <iso> }`, 10 s timeout. 2xx → store the fingerprint, `lastSentAt`, `lastStatus`, clear `lastError`. Failure → record `lastStatus`/`lastError` and keep the old fingerprint so the next minute retries; after 3 consecutive failures store the fingerprint anyway (give up on that change) and keep the error visible. Setting the URL stores the current fingerprint, so setting it does not fire immediately.
- When no webhook is set the cron only reads one setting and returns.
- Deploy: the worker exports `scheduled`; the Build Output `worker.config.json` declares the cron trigger. **Verify the exact Build Output field name for crons in the cf docs** (https://developers.cloudflare.com/cf/llms.txt and the projects/config pages) before writing it; if cf's prebuilt deploy cannot carry crons, stop and report rather than inventing a workaround. Local `dev` does not run the cron; document that the webhook works in production.
- Docs: Cloudflare Pages / Netlify / Vercel deploy hooks are plain URLs that accept a POST, so they work as is. GitHub Actions needs a token and is out of scope (a small relay is the user's choice).

## 3. Expiring entries (`unpublishAt`)

- Entry property `unpublishAt` (ISO 8601 with offset, like `publishedAt`; `null` = never). Stored in `entries.unpublish_at`, kept in revisions (`entry_revisions.unpublish_at`), compared in `sameContent`, brought back by revision restore together with `publishedAt`.
- Visibility: public and reader callers see a published entry only while `publishedAt <= now < unpublishAt`. Apply it everywhere `canRead` / the public list filter / reference resolution decide visibility. Staff keys see it, as with scheduled entries. The status stays `published`; nothing runs at the time.
- Set via `publish` (CLI `entries publish --until <time>`, MCP `publish_entry` `unpublishAt`, publish request body), and via update (`unpublishAt` in the patch; `null` clears). Unpublishing clears it? No: unpublish keeps it, like `publishedAt`.
- Validation: must be a valid datetime and later than the entry's `publishedAt` when both are set (issue path `unpublishAt`, hint names both times).
- Query: `unpublishAt` is filterable and sortable like `publishedAt` (`filter[unpublishAt][lte]=<now>` lists expired entries for staff).
- Export/import: included per entry (optional on import, so a 0.7.0 export imports).
- The public cache means an entry disappears up to a minute late; say so, as for scheduling.

## 4. `unique` field option

- `unique: true` on `text` and `number` fields, top level only (not inside a `list`; reject elsewhere with a clear issue at the `unique` path).
- On every write (create, update, `PUT` on a single collection is moot but harmless, import, revision restore), a non-empty value must not equal the same field's value in another entry of the collection, **including entries in the trash** (as with slugs, so a restore cannot create a duplicate). Empty / null is not checked. Comparison is exact (case-sensitive text, numeric equality for numbers).
- Error: the existing validation error shape, message `already used by another entry`, `expected` `a value no other entry has`, `received` the value, hint naming the other entry's id (and slug when it has one). Use the same error code family as a duplicate slug.
- Race: make the guard part of the writing statement (`NOT EXISTS` on the same condition) so two concurrent writes cannot both pass; a lost race surfaces as the existing `conflict`.
- Adding `unique` to a field does not re-check existing entries (same as `pattern`); the next write of a duplicate is refused. Export does not drop duplicates.

## Surfaces to update (all four)

MCP tool descriptions (create/update_collection: `href`, `unique`; publish_entry/update_entry: `unpublishAt`), MCP instructions where scheduling is mentioned, HTTP routes, CLI (`webhook`, `--until`), `guide`/`check` output if they list options, docs/reference.md, CHANGELOG `## 0.8.0`, README feature list if it enumerates features.

## Left to the builder

File layout (e.g. `core/feed.ts`, `core/webhook.ts`), test split, exact XML escaping helper, fingerprint query shape, how `schemaState` names the upgradable state.

## Release

0.8.0. The gate is `npm run build:worker && npm run typecheck && npm test && npm run build`. Merge, push and the tag push wait for the owner.
