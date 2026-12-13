# femtocms 0.12.0: old slugs lead to the entry (former slugs)

## Intent

When an entry's slug changes, every URL that used the old slug (shared on social media, in search results, in other
sites' links) becomes a 404. Only femtocms knows which entry a slug used to belong to, so only femtocms can send those
visitors on. With this, renaming a published entry's slug is safe: the old URL answers with the entry, and the pages
femtocms renders send a permanent redirect (301) to the new URL, so search engines move the page's standing over.

This follows the owner's rule for new features: add only what an AI cannot reproduce without it. An AI renaming a slug
cannot know later that the old one was ever used; the history has to be kept where the writes happen.

## Goals

- A read by a former slug finds the entry that last used it, when no entry currently uses that slug.
- Pages femtocms renders (an attached site, PHP via `POST /api/render`, `femtocms/render`) answer a former-slug article
  URL with a 301 to the entry's current URL.
- embed.js on a `?slug=` page shows the entry and replaces the address bar's URL with the current slug.
- Former slugs survive revision pruning, export/import and `deploy`'s first transfer.

## Non-goals

- Former slugs never reserve anything. Any entry may take a former slug as its own; the current holder always wins.
  (The owner chose this: a forgotten old slug must never make a save fail.)
- No general redirect table (arbitrary path → path). Only entries' own former slugs.
- Writes by a former slug (update, delete, publish by old slug) are not resolved: they stay `not_found`, so a write
  never lands on an entry the caller did not name.
- Former slugs are not shown in entry responses or the MCP tools' entry output (export carries them).
- No redirect for collections without slugs in their URLs (an `href` with `{id}`): ids never change.

## Anti-goals

- A former slug must never reveal anything a public reader cannot see: a draft, a scheduled or an expired entry, or
  one in the trash, is `not_found` by its former slug, exactly as by its current one (no 301 that leaks a new slug).
- No redirect chains: whatever the number of renames, an old URL redirects once, straight to the current URL.

## Approaches considered

- **A. Read old slugs from revisions** (no schema change). Revisions already hold each replaced version's slug. Rejected:
  revisions are pruned (newest 20 per entry plus one per author), so an old slug disappears after enough edits, and
  `export` does not include revisions, so a rebuild or `deploy`'s first transfer loses every old URL. References must
  stay; this would break them silently.
- **B. A small table of former slugs** (chosen). One row per (collection, slug) pointing at the entry that last used
  it. Indexed lookup, cleared when a slug is taken again, carried by export.
- **C. A JSON column of former slugs on each entry.** No index for the lookup, and "the current holder wins / the last
  user wins" needs the same bookkeeping as B spread over many rows. Rejected.

## Design

### Storage

A migration adds:

```sql
CREATE TABLE entry_former_slugs (
  collection_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  replaced_at TEXT NOT NULL,
  PRIMARY KEY (collection_id, slug)
);
CREATE INDEX entry_former_slugs_entry ON entry_former_slugs(entry_id);
```

The schema version goes up by one (see "Schema version" in docs/reference.md; `upgrade` applies it).

### Keeping it up to date (every write path that sets a slug)

On create, update, `PUT` on a single collection, revision restore, trash restore and import:

- **Taking a slug:** when an entry's slug becomes `s`, delete the row (collection, `s`), whoever it pointed at. The
  current holder always wins, and "the entry that last used it" stays true if that holder is later deleted.
- **Leaving a slug:** when an entry's slug changes from a non-null `old` to anything else (another slug or null), upsert
  (collection, `old`) → this entry, `replaced_at` = now. Recorded for drafts too: visibility is decided at read time.
- **Permanent delete** (emptying the trash, for entries or a whole collection) deletes the rows pointing at the removed
  entries. Moving to the trash keeps them (a restored entry gets its old URLs back).

Do it in the same batch as the entry write, so a failed write leaves no row behind.

### Reading by a former slug

Only `GET /api/<collection>/<idOrSlug>` and the server renderer's keyed entry reads (`coreLoader`, which uses the same
core function) resolve former slugs. Order:

1. An entry not in the trash whose id or slug is the key: as today.
2. Otherwise, the row (collection, key) in `entry_former_slugs`, joined to its entry not in the trash.
3. The entry found is then subject to the usual visibility for the caller (public, read key, staff, preview token). Not
   visible → `not_found`, as for its current slug.

The response is the same `200` with the entry as a read by its current slug; the entry's `slug` is the current one, so
any client sees that the key it asked with is a former slug (`key !== item.id && key !== item.slug`). Preview reads
(`?preview=`) resolve the same way.

### Pages femtocms renders: 301 to the current URL

The renderer already knows the keyed article (`RenderedArticle { collection, key, item }`). When `item` is found and the
key is neither its id nor its slug, the page is not rendered; the response is a `301` to the article's canonical URL
(the same URL `canonicalFor` writes into `<link rel="canonical">`):

- **Attached site** (`serve.ts`): path-style `/news/old` → `Location: /news/new` (absolute, the request's origin);
  query style `news?slug=old` → the same page with `slug=new`, other query parameters kept. `Cache-Control` as for
  public pages; never a 301 for a preview request (render the entry instead, so a draft preview link keeps working).
- **PHP** (`POST /api/render`): answers `301` with the `Location` header and an empty body. `femtocms.php` passes the
  301 and `Location` through to the visitor and does not store it in its file cache (the next visit asks again; the
  Worker's answer is cheap).
- **`femtocms/render`**: `RenderResult` gains `redirect: string | null`, the URL to redirect to when the page asked for
  a former slug. For `?slug=` pages it is the page URL with `slug` replaced. For `route` pages it is the page URL with
  the last path segment replaced, when that segment is the key; otherwise null and the caller can decide from
  `article`. `renderResponse` sends a 301 when `redirect` is set.

### embed.js

On a `?slug=` page, when the entry arrives and the requested slug is neither its id nor its slug, embed.js renders it and
calls `history.replaceState` with the URL whose `slug` is the current one (other parameters and the hash kept). No
redirect: the browser already has the page. Path-style article URLs are served by a server, which redirects first.

### Export and import

Each exported entry gains `formerSlugs: string[]` (omitted when empty), newest first. Import writes them back, skipping
any that is the current slug of an entry in the same collection (the holder wins). The export format version stays
compatible: an older export without the field imports as before.

### What the AI is told

One line in the MCP notes and the update tool's description: changing a published entry's slug is safe; old URLs keep
working and the pages femtocms renders redirect to the new one. One line in docs/reference.md under Entries, and a
short section with the rules above (who wins, visibility, writes not resolved, where the 301 happens).

## Constraints

- Lookups stay one indexed query in the common case (the current slug); the former-slug query runs only on a miss.
- embed.js size: keep the addition small (one comparison and one `replaceState`).
- Must work on PHP 7.4+ (femtocms.php) and in `femtocms/render` without new dependencies.
- Pre-1.0: no compatibility shims beyond reading old exports.

## Left to the builder

- Where the shared "find by key, else by former slug" helper lives in `core/entries.ts`, and how the write paths share
  the take/leave bookkeeping.
- Exact tests, following the existing shared render fixtures where a renderer is involved (`spec/render/*.json` covers
  markup; the redirect is a response-level behavior, so it gets serve/render-endpoint/lib tests and a PHP test).
- CHANGELOG wording and the guide/MCP line wording.
