# femtocms 0.16.0 design: stop wasting D1 reads

Date: 2026-12-16. Status: approved by the owner ("オススメでGO", 2026-12-16); builder check done, rulings below ("Builder check rulings").

## Why

0.15.0 was driven by a real ~2,630-product catalog. Measuring it on real D1 showed that D1 bills every row a statement visits (every row of a scan, every row a `json_each` expands, and, locally, a temp B-tree sort counts its rows again), and the Workers Free plan stops at 5M rows read and 100k rows written per day, 50 D1 queries per invocation and 10 ms CPU. One `media delete` read 3.6M rows. The owner asked for every other operation to be checked the same way.

An audit (local miniflare, a seeded site of 3,000 entries, 1,000 media, 5,000 revisions; `meta.rows_read` of every statement recorded) found that the most common requests are the most wasteful:

| Request | Today |
|---|---|
| Public list (`GET /api/<c>`, embed, server render, feed, MCP list) | ~8,300 rows |
| Sitemap | 5,663 rows |
| Webhook check while a URL is set | 5,854 rows **every minute** ≈ 8.4M rows a day (more than the Free plan alone) |
| `GET /api/usage` | 62,335 rows, 37 statements (close to the 50-query limit) |
| Serving one media file | 2 sequential D1 round trips |
| Server-rendered article page with 3 embeds | 11 round trips, 21 statements |

About 600 uncached list views a day use up the Free plan on such a site. The owner also asked whether femtocms should raise its limits on Workers Paid; the study (below, "Plans") concluded it should not, but found stale numbers and missing warnings to fix in the same release.

## Goals

1. A public list page reads about as many rows as it returns, not the whole collection.
2. The webhook check costs rows in proportion to what changed, not to the size of the site.
3. `usage`, media serving and server render do not repeat work or round trips.
4. The text that tells the owner and the AI about Cloudflare limits is correct for both plans, and Cloudflare's own limit errors come back explained.
5. Prove the savings on real D1 before release.

## Non-goals

- No plan detection and no plan-dependent caps. Cloudflare already applies Paid runtime limits to Paid accounts (femtocms sets no `limits` block); femtocms's own caps come from plan-independent limits (128 MB memory, D1's 100 bound parameters and 2 MB string, R2, the zone plan's request body size). A cap raised from a stored "paid" would turn a later downgrade into errors, and on Paid the same waste costs money instead of stopping.
- No keyset/cursor paging, no partial unique indexes (L8), no changes to revisions/trash-entry/preview round trips (L6), `updateCollection` internals (L7), or the usage byte query (L9). These stay as deferred follow-ups.
- No change to what any list returns or in which order (except the `total` field, see below).

## Anti-goals

- A list that skips, repeats or reorders entries compared with 0.15.0.
- A webhook that misses a change the public can see (including a scheduled `publishedAt` or `unpublishAt` arriving with no write).
- A per-request cache that serves stale collection definitions to a write.

## Decisions

### D1. List ordering without `IS NULL` where it cannot matter (audit F2)

`orderSql` (worker/src/core/query.ts) emits `x IS NULL, x DESC|ASC` for every key so NULLs sort last. That wrapper stops SQLite from using the `entries_list` index and forces a full sort of every visible row. SQLite already sorts NULLs last under `DESC`. So: emit `x IS NULL` only for an ASC key whose column can be NULL in this query. `created_at`, `updated_at` and `id` are never NULL; `published_at` is never NULL for non-staff callers (their WHERE has `published_at <= ?`). `json_extract` sort keys keep the wrapper. The order of every list stays identical; a test pins that drafts still come last in `status=all`. Measured: 5,501 → 21 rows per default public page.

### D2. `total` only on request; lists return `hasMore` (audit F3) — owner approved

Every list also runs `COUNT(*)` over the same WHERE (2,751+ rows; 4,813 with a `json_each` filter). Only the "Load more" pager and the CLI footer use it.

- Entry lists and the media list return `{ items, limit, offset, hasMore }`. They fetch `limit + 1` rows and drop the extra one.
- `?total=1` (HTTP), `total: true` (MCP `list_entries`, `list_media`) adds `total` with the count, as today.
- embed.js and the server renderer drive "Load more" from `hasMore`. The server writes `data-femtocms-more="1"` (instead of `data-femtocms-total`) beside `data-femtocms-offset`; embed.js reads it. Neither asks for `total`.
- The CLI `entries list` / `media list` ask for `total` and keep the `Total:` footer.
- Docs: the reference's "Reading a whole collection" loop uses `hasMore`; the response shape lines and MCP descriptions change; CHANGELOG notes the change under a "Changed" heading for API users.

Together with D1, a default public list goes from ~8,300 rows to ~130 (audit measurement).

### D3. Webhook check proportional to changes (audit F1)

`webhookFingerprint` (worker/src/core/webhook.ts) aggregates over every public entry every minute while a URL is set. Replace the per-minute work with a cheap change signature, and compute the exact fingerprint only when the signature moved:

- The signature is read from indexes only: `MAX(entries.updated_at)`, the count of trashed entries, `COUNT(*)`/`MAX(updated_at)` of collections, and whether any `published_at` or `unpublish_at` falls in (previous tick, now]. It is stored in `settings` beside the fingerprint.
- If the signature is unchanged, the tick ends (target: under ~100 rows). If it changed, compute the fingerprint exactly as today and fire only if the fingerprint changed (so a draft edit still does not fire).
- The builder must confirm that every write that can change what the public sees moves the signature (entry create/update/publish/unpublish/trash/restore/hard delete, collection create/update/rename/trash/delete, `public` flag changes) and add a test per kind, plus a test that a scheduled `publishedAt` arriving fires with no write. If some path does not move `updated_at`, the builder extends the signature rather than that path.

### D4. One migration: `0006_v8.sql`, schema version 8 — owner approved

Indexes for D3 and for the admin lists the audit measured:

- `entries(updated_at)`, `entries(published_at)`, `entries(unpublish_at) WHERE unpublish_at IS NOT NULL`, `entries(deleted_at) WHERE deleted_at IS NOT NULL` (webhook signature, trash list and empty trash — audit F1, L3).
- `entries(collection_id, deleted_at, published_at DESC, created_at DESC, id)` for staff `status=all` lists, deep offsets and the sitemap (audit L1, L2); the builder checks with `EXPLAIN QUERY PLAN` whether it supersedes `entries_list` and drops whichever is redundant.
- `media(created_at)` and `media(deleted_at) WHERE deleted_at IS NOT NULL` for the media list and trash (audit L3, L4).

Exact index set and names are the builder's, as long as each listed query plans onto an index. Each index costs about one row written per save; that is accepted. Upgrade from v7 applies it like the earlier migrations; `femtocms upgrade` and `dev` keep working from v4+.

### D5. `usage` image check folded into the pass that already reads every entry (audit F4)

The image-field check (worker/src/core/media-usage.ts) re-reads and re-sorts the rest of the collection for every 500-row page (O(N²/500)). Fold it into `usedMediaIds`' single pass over all entries, read `mime_type` with the media statement `getUsage` already sends, and skip the `JOIN entries` in `usedMediaIds` when trashed entries are not being ignored. Target: ~11k rows and ~20 statements for the audit site (from 62,335 and 37). Raise the scan page from 500 to 2,000 rows (plan-independent; keeps a Free site under the 50-query limit up to ~4× more entries and revisions), after checking memory with the largest realistic rows.

### D6. Media serving in one round trip (audit F5)

`findRow` then `pickVersion` (worker/src/core/media.ts) become one statement: the media row LEFT JOIN the requested or current `media_versions` row. Same responses, headers and fallbacks (a missing old version still serves the latest).

### D7. Read each collection once per request; expand in one statement (audit F6)

- A per-request collection memo on `Ctx`, seeded by `listCollections` and by `readTarget`, used by read paths (server render loader, feed, expand, preview, MCP `get_entry`). Writes and anything that changes collections read fresh and never consult the memo.
- `loadExpanded` reads the targets with one statement (entries joined to collections) instead of collection-by-collection.
- The feed passes its collection to `listEntryRecords` instead of reading it twice.
- Small cleanups from the audit: a list GET no longer reads an unused single-collection entry row (L10); the users lookup is not sent when there are no ids (L11).

Target: the 3-embed article page in ~6 round trips (from 11).

### D8. Plans: correct text, explained limit errors (plan study)

- Text that names Cloudflare limits states both plans where they differ: D1 database size (Free 500 MB, Paid 10 GB), D1 daily rows (Free stops with an error, Paid is billed), Cron Triggers (Free 5, Paid 1,000 — the current "250" is stale), CPU per request (Free 10 ms, Paid 30 s). Sources: CLI `usage` output, MCP `get_usage` description, `webhook` command help, docs/reference.md, the AI guide where it mentions limits.
- The request body limit is the zone plan's (100 MB on Free and Pro), not the Workers plan's; fix the wording.
- `usage` warns when D1 passes 400 MB ("80% of the Workers Free limit; Paid allows 10 GB"), mirroring the R2 warning.
- Cloudflare's own limit errors become `FemtoError`s with a hint ("a Workers Free limit; Workers Paid raises it"): at least "Too many API requests by single worker invocation" (D1 queries per invocation) and the D1 daily rows-read/rows-written limit errors. Exact error texts are unverified; match conservatively, keep the original message, and record in the plan which texts were confirmed. Never retry them as transient.

## Approaches considered

- **Plan-dependent caps** (detect `workers_paid` with `cf accounts subscriptions get` at deploy and store it): rejected, see Non-goals. Plan display in `usage` was also left out; stating both plans is enough.
- **Webhook: mark dirty on every write** (a settings flag set in each write batch): rejected because it adds a write to every save on every site, including the many without a webhook, and still needs a time-window check for scheduled changes. The signature approach costs nothing when no webhook is set.
- **Webhook stopgap: check every Nth minute**: rejected as the fix (it delays every webhook by up to N minutes), acceptable only if D3 proves infeasible.
- **Keep `total` and add a covering index**: rejected; the audit measured the same 2,751 rows with a covering index. Counting is inherently a scan.

## Verification

- Unit/integration tests in the existing suites, plus `worker/test/round-trips.test.ts` pinning the new round-trip counts, and a rows-read regression test using the audit's harness approach (a D1 proxy recording `meta.rows_read`) for: default public list, filtered list, feed, sitemap, media serve, webhook tick (unchanged and changed), `usage`.
- Real Cloudflare acceptance on throwaway sites (destroyed afterwards; `femtocms-site` and `daiwa-cms` untouched): seed ~3,000 entries on 0.15.0, measure `rows_read` for the same requests, upgrade to the branch, measure again. This also settles whether real D1 counts temp-B-tree sorts twice. Upgrade from v7 to v8 with unique fields present must succeed.

## Left to the builder

Exact index names and set (D4), the signature query shape (D3), the memo's API (D7), the scan page size after the memory check (D5), the error-text matching (D8), and test file placement. Rulings go in the plan's ledger.

## Builder check rulings (2026-12-16)

A builder read the design against the code. Each point was settled by the controller under the owner's delegation; they override the sections above where they differ.

1. **Trash and restore do not move `updated_at`** (trash.ts sets only `deleted_at`/`trashed_with`), so D3's signature would miss "A trashed and B restored in the same minute", and counting trashed rows grows with the trash (a trashed 2,600-entry collection ≈ 3.7M rows a day). Ruling: a `settings` counter (e.g. `key='public_seq'`) is incremented inside the same batch by every path that changes visibility without moving `entries.updated_at` or `collections.updated_at`: trash and restore of entries and collections, hard deletes of live rows if any exist, and collection `public` flag or rename paths if they do not move `collections.updated_at`. The signature becomes: `MAX(entries.updated_at)`, live collections' `COUNT` and `MAX(updated_at)` plus their rowid sum (the table is tiny), the counter, and the scheduled-time window. No trashed-row count. Ordinary saves gain no write. Cost if wrong: a missed path means a missed webhook; the per-kind tests in D3 guard it.
2. **Mixed versions after D2.** Ruling: embed.js and the shared renderer read both forms — `data-femtocms-more` / `hasMore`, falling back to `data-femtocms-total` / `total` when present — so HTML rendered by 0.15 and still cached keeps its "Load more". The Worker does not send `total` unless asked. An older pinned `femtocms/render` talking to a 0.16 Worker loses "Load more": the CHANGELOG says to upgrade `femtocms/render` together with the Worker (refinement over compatibility before 1.0). spec/render/pager.json, nested-pager.json and scripts/bench-render.mjs are updated with the change.
3. **The query pages actually send is `sort=-publishedAt`** (render/core.js `DEFAULT_SORT`), which after D1 is `ORDER BY published_at DESC, id`, not the default order the audit measured. Entries imported together often share `published_at`. Ruling: the index set must serve both the embed/render order (`published_at DESC, id`) for published lists and the default order, and the rows-read tests include 1,000 entries sharing one `published_at` for both orders; target: a page reads at most about `limit + 1` rows plus the tie group's index walk, never the whole collection. The builder picks the indexes with `EXPLAIN QUERY PLAN` and may change D4's list accordingly.
4. **New single-column indexes can change today's plans** (e.g. `sort=-updatedAt` on a small collection walking a site-wide `updated_at` index; D1 has no ANALYZE statistics). Ruling: prefer indexes that lead with `collection_id` or are partial; run `EXPLAIN QUERY PLAN` over every existing list, feed, sitemap, trash, media and webhook query before and after the migration, and pin the important plans in a test. Use a unary `+` where a column must not drive an index.
5. **Webhook retries.** Ruling: the signature and the window start ("previous tick") are saved only when the fingerprint is saved (sent, given up after the failure limit, or unchanged). A failed delivery saves neither, so the next tick retries and a scheduled change whose window passed is still delivered. `setWebhook` saves both.
6. **Upgrade write cost.** Creating each index writes about one row per indexed row; new entries write about one more row per index. Ruling: keep the new index set minimal (rulings 3–4), state in the CHANGELOG and docs that `upgrade` writes about (entries × new entry indexes) rows once, and have `upgrade` warn before applying 0006 when that estimate exceeds 50,000 rows on a site (half the Free daily limit), saying to run it again the next day if D1 refuses.
7. **The collection memo (D7).** Ruling: any collection write in the request clears the memo; reads after a write in the same request (e.g. a JSON-RPC batch on `/mcp`) read fresh. Preview builds its own context and simply does not use the memo.
8. **Cron Trigger numbers.** Ruling: verify the current Free/Paid Cron Trigger limits on developers.cloudflare.com during implementation and use what the page says (the plan study read 1,000 for Paid); record the source in the plan's ledger.
9. **D5 detail.** Reaching ~11k rows also means taking entry and revision counts from the scan itself instead of separate `COUNT` statements.
