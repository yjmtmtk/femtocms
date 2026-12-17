# femtocms field indexes — design

Date: 2026-12-17. Owner: "では、索引の機能を設計して進めて" (design and proceed).

## Intent

A list that filters or sorts on a `data` field (`filter[group]=…`, `sort=-recommended`) evaluates `json_extract` on
every row of the collection: its cost grows with the collection, and nothing outside femtocms can fix it. A catalog
client (2,630 products, Workers Paid) got D1 `503 unavailable` ("overloaded") when product pages were rendered
uncached in parallel. D1 runs one database's queries one at a time, so every millisecond a list spends is queue time
for everyone else.

Catalog lists ("other colours of the same model", "related items in the same category") are common to every site
that lists products, so this belongs in femtocms. A site cannot add and maintain indexes on femtocms's database by
itself: by the project's rule, femtocms provides it.

## Evidence (real D1, 2026-12-17)

Spike on a throwaway site with 3,000 products; full report in the session scratchpad (`idx-spike-report.md`).

| Query | Today | Field index, no stats | Field index + `PRAGMA optimize` | Composite (filter + sort) |
|---|---|---|---|---|
| `filter[group]=X&sort=code` (4 matches) | 3,006 rows read per request | unchanged (index ignored) | 11.7 rows | – |
| `filter[category]=C&…&sort=-recommended,-publishedAt&limit=8` (C = 52 % of rows) | 3,601 rows | unchanged | about 1,200–3,100 rows (still sorts the matches) | 9–11 rows, no sort, in every category |

- SQLite ignores a new expression index until statistics exist, because `entries_status` matches more equality terms.
- D1 accepts `PRAGMA optimize`. It writes `sqlite_stat1` (approximate, analysis limit) and the plans match a full
  `ANALYZE`. Its own cost: about 14 rows read, 0 written, about 5 ms. `ANALYZE` costs a full scan (60,000 rows read
  on 3,000 entries).
- Once statistics exist, indexes created later are used without their own statistics.
- `INDEXED BY` works on D1 too, but a missing index is a hard 400 error. Not used.
- A composite index that also covers the list's ORDER BY is chosen even without statistics, and it is the only thing
  that helps a filter matching a large share of rows.
- The indexes femtocms already makes for `unique` fields are not used by list filters today (no statistics). They are
  used after `PRAGMA optimize`.
- Load test, 60 s of the two lists alternating: today, 16 parallel requests got 663 × 503 out of 5,208 (12.7 %).
  With indexes and `PRAGMA optimize`, 0 × 503 out of 9,739, at 11 rows read per request.

## Goals

- A field can be declared indexed in the collection definition. femtocms creates, keeps and drops the index.
- List queries actually use the indexes (deterministically, without statistics).
- "Filter, then sort" lists can be served by one index without a sort step.
- Adding or removing an index is safe on a large collection and on the Free plan, and `upgrade` brings existing sites
  in line, which also makes today's `unique` indexes effective.

## Non-goals

- Automatic indexes chosen by femtocms from observed queries.
- Indexes over several filter fields, fields inside a `list`, or nested paths.
- Full-text search.
- A query-plan or slow-query viewer.

## Anti-goals

- No raw SQL or index names in the definition: the definition speaks the API's language (field names and the `sort=`
  syntax).
- Never fail a list because an index is missing or its statistics are stale: indexes only make a list faster.

## Approaches considered

| | Approach | Verdict |
|---|---|---|
| A | `"index"` on a field; femtocms keeps the indexes like the `unique` ones and makes lists with an `=` filter on an indexed field prefer it (unary plus; revised: no statistics) | **Chosen** |
| B | Force the index in the generated SQL with `INDEXED BY` | Rejected: a missing index becomes a 400 on a public list, and the generator would have to pick one index when a list filters on two indexed fields |
| C | Collection-level free-form index list (`"indexes": [["category","-recommended"]]`) | Rejected for now: more to learn and to validate. The field-level form covers the reported lists. |

## The definition

On a top-level field:

- `"index": true`: an index on the field, followed by the collection's default list order (newest first), so
  "filter on this field, default order" needs no sort step.
- `"index": { "sort": "-recommended,-publishedAt" }`: an index on the field followed by that order. The value uses the
  exact `sort=` syntax of a list, so the AI copies it from the list it wants to speed up. The index serves lists that
  filter on the field in that order, and lists sorted first by a field's value; other orders run as before.
- One index per field. A field with `unique: true` already has one; `index` on it replaces that index's shape (the
  uniqueness check keeps working because the field is still the index's first column after `collection_id`).
- Allowed on the field types a list can filter on with `=` (the builder lists them from query.ts). Refused with a
  clear message on other types and on fields inside a `list`. Sort keys in `index.sort` must be valid `sort=` keys of
  that collection.
- `collections update` adds, changes or removes it. Removing a field or the collection removes its index.

## Keeping the indexes, and making lists use them (no statistics)

Revised 2026-12-17 during the build, by the design authority: statistics (`PRAGMA optimize`) are dropped. They change
plans site-wide (measured locally: entry/collection joins read every entry on a young site; a one-collection site's
draft list became a full scan), which breaks the anti-goal that indexes only make lists faster. No site has
`sqlite_stat1` today, so without statistics every existing plan stays as it is.

- The index's expressions are exactly the WHERE and ORDER BY expressions query.ts emits (`json_extract(data, '$.f')`,
  the `x IS NULL,` prefix rules, `published_at DESC`, the `id` tiebreak), so the planner can match them. Tests pin
  the equality.
- A list that filters with `=` on an indexed field of its collection (`index: true`, `index: { "sort" }` or `unique`)
  writes the terms the built-in order indexes could match beyond `collection_id` with SQLite's unary plus
  (`+deleted_at IS NULL`, `+status = ?`), so those indexes can use only `collection_id` while the field index uses
  `collection_id` and the field. It works like `INDEXED BY` without the error: a missing index means the collection is
  scanned, never a failed list. Lists without such a filter emit exactly today's SQL.
- A composite index that serves the list's ORDER BY is chosen without statistics (spike), with or without the prefix.
- Index names follow the `unique` scheme (case-safe) with their own prefix; femtocms drops only indexes with its
  prefixes. `upgrade` builds missing indexes (and so makes today's `unique` indexes effective for list filters).

## Cost and limits

- Creating an index writes one row per entry of the collection; every later entry write writes one extra row per
  index. The reference states this next to the Free plan's daily write limit, and `collections update` reports how
  many rows the new index will write when the collection is large.
- A collection may have at most a small number of indexes (the builder picks the cap, about 5) to keep writes bounded.

## Two small fixes from the same report

- **D1 read retries:** reads are retried twice within about 0.1–0.3 s, then a 503 is returned. Stretch the read retry
  so it can ride out a few hundred milliseconds of overload (writes stay sent once). The builder picks the schedule.
- **Render failure reason:** when `femtocms/render` (and the Worker's server render) fails because a list request
  failed, the thrown error's message names the HTTP status and the collection (for example `HTTP 503 for products`),
  so it appears in Workers Logs.
- A failed nested list still fails the whole page (unchanged, deliberately): a page missing its side lists must not be
  cached.

## Docs and guide

- Reference: the `index` field option, the cost, how to pick between `true` and `{ "sort" }`.
- `guide` and the MCP site-building notes: one line telling the AI to index the fields its list templates filter on
  in large collections, with `sort` matching the list's `sort=`.

## Left to the builder

- Exact index naming, the retry schedule, the index cap, the type list.
- Whether `check` warns about a template filtering on an unindexed field (only if it is cheap and quiet).
