# femtocms 0.19.0 design (was 0.18.0): read a collection in few requests, write many entries in one, say what an upgrade needs

Date: 2026-12-16. Status: **moved from 0.18.0 to 0.19.0 and to be revised** (owner, 2026-12-16: the Markdown renderer swap ships first as 0.18.0; this design will change to "limit up to 1,000, the server returns fewer when heavy, `nextOffset`", `html=1` opt-in, and batch creation only with `"create": true` — pending). Was: draft for the owner's review. The three items and their main decisions were approved by the owner; every other decision is marked **Builder's call** with its reason. A builder check (2026-12-16) raised four points; the controller's rulings on them are marked **Controller's call** and override anything they contradict.

## Why

The same production site that drove 0.15.0 and 0.16.0 (2,897 entries, 2,630 of them products of about 2.2 KB; its own Worker renders pages with `femtocms/render`) asked for three things.

1. **Reading a whole public collection takes too many requests.** `limit` stops at 100 (`MAX_LIMIT`, worker/src/core/query.ts), so 2,630 products take 27 requests: 2.9–4.2 s and 2.5 MB. The site's Worker fetches them, and 27 fetches sit close to the 50 subrequests a Workers Free invocation may make. Each page also re-walks the pages before it: `OFFSET` visits the skipped index rows, so 27 pages of 100 read roughly 27 × 101 + 100 × (0 + 1 + … + 26) ≈ 38,000 rows to return 2,630 (estimate; the acceptance run measures it).
2. **A bulk change is thousands of requests.** "Raise every product's price by 3 %" is 2,630 single writes: about 1.4 s each on 0.14; 0.15 cut each write from 10 D1 round trips to 3, but the request count stays 2,630. An AI driving that either gives up or runs parallel writers, which is what overloaded D1 in the 0.15 report.
3. **An upgrade does not say what else must change.** 0.16.0 changed lists to `hasMore`, and a site's `femtocms/render` had to be upgraded with the Worker or it lost "Load more". Only the CHANGELOG said so; `upgrade` printed nothing.

## Goals

1. A public collection of ~3,000 entries is read in 3 requests when the caller names the fields it needs, with the same items in the same order as 30 pages of 100.
2. Up to 100 entries are created or updated in one request: all of them or none, with the same validation, permissions, revisions, unique checks and warnings as single writes (an item that changes data and status together keeps one revision, see "Controller's call" under item 2).
3. `upgrade` ends with the "action needed" notes of every release between the version production ran and the one just deployed, and says when a site's `femtocms/render` must be upgraded too.
4. Measured on real Cloudflare before release: rows read and written, wall time, Worker CPU and response size.

## Non-goals (owner decided)

Number formats (`data-format`), select labels, expand field lists, `distinct`, `images.0`, computed fields, JSON-LD, `_worker.js`, `titleField`, pruning revisions. Also not in this release: raising the media list's limit (it stays 100), keyset or cursor paging, server-side expressions ("price × 1.03"), deleting, trashing or restoring in a batch, and batches on `single` collections.

## Anti-goals

- A batch that saves some items and not others, or that answers "saved" for an item that was not.
- A batch that lets a role do to one entry what the single write would refuse (a contributor changing what the public sees, above all).
- A large page that skips, repeats or reorders entries compared with pages of 100.
- A public page whose embed suddenly gets more than 100 entries.
- An upgrade that fails, or stops early, because of the notes. They are advice.

## Constraints

Sources: Cloudflare's D1 limits page (developers.cloudflare.com/d1/platform/limits/, read 2026-12-16), the Workers numbers already in docs/reference.md and the 0.16.0 plan, and the 0.16.0 acceptance measurements.

| Limit | Value | Where it binds here |
|---|---|---|
| D1 queries per Worker invocation | 50 Free, 1,000 Paid; **a `db.batch()` counts as one query** | The batch write is one query however many statements it holds. |
| D1 statement length | 100 KB per statement, also inside a batch | Statements stay small: values are bound, ids go in as JSON arrays (`json_each`). |
| D1 bound parameters | 100 per statement | The longest statement (guarded UPDATE) binds ~15 plus 2 per unique field. |
| SQL function arguments | 127 | `json_object` in the list projection takes 2 per field: at most 63 fields (else full rows). |
| D1 row / string | 2 MB | Unchanged; one entry's data. |
| D1 query duration | 30 s, **for the whole batch call** | A 100-item batch is a few hundred short statements (estimated tens of ms). |
| D1 result size | 50 MB per query | Bounded by the projection (item 1). |
| D1 daily rows | Free: 5 M read, 100,000 written | A saved entry wrote ~8 rows on 0.16 (acceptance), so updating 2,630 products writes ~21,000 rows once. |
| Workers CPU | 10 ms Free, 30 s Paid (default) | The tightest limit for both a 1,000-entry page and a 100-item batch (estimates below). |
| Workers memory | 128 MB | Batch body capped at 10 MB (Builder's call below). |
| Subrequests | 50 per invocation on Free | The site's own Worker: 27 fetches become 3. |

Philosophy: very small; add only what an AI cannot reproduce. An AI can loop single writes, but it cannot make 2,630 requests cheap, atomic or within a subrequest budget, and it cannot know after the fact which release needed a `femtocms/render` upgrade. Everything works the same in `dev` (miniflare) and on Cloudflare; PHP hosting and `femtocms/render` are not changed.

## Item 1: up to 1,000 entries per page with `fields`

### Decision (owner): `fields` raises the maximum to 1,000

`GET /api/<collection>?fields=title,code,price&limit=1000` returns up to 1,000 entries. Without `fields` the maximum stays 100, and the default stays 10.

- **Which requests qualify.** The page maximum is 1,000 when the request has `fields` (an empty `fields=` counts: it asks for no data fields), names **no `markdown` field** of the collection in it, and has **no `expand`**. Otherwise it is 100. **Builder's call:** a Markdown field means rendering HTML for every entry (`renderMarkdownFields` in present.ts), and `expand` means a second read and more shaping per entry. At 1,000 entries either would blow the Workers Free CPU limit. Excluding both keeps the rule to one sentence.
- **A larger limit is lowered, not refused**, as today: `limit=5000` with qualifying `fields` gives 1,000, and without them 100. The response's `limit` says what was used. **Builder's call:** the same query string comes from page embeds and scripts that may already send a large `data-limit` or `limit`, and a page must not break. The docs loop advances by `page.items.length`, so a client that asked for more than it got never skips entries.
- **Pages and embeds are unchanged.** `embed.js` and `femtocms/render` clamp `data-limit` to 100 themselves (`clampLimit`, render/core.js) and send no `fields` to the API, so no public page gets more than before.
- **`hasMore`, `offset`, `total` and order work as they do now.** The page asks for `limit + 1` rows; `total=1` still counts every match; the order ends with `id`, so pages of 1,000 hold exactly the items of ten pages of 100.
- **Same rule for every caller and every way in** (HTTP, MCP `list_entries`, CLI `entries list`). Staff lists (`status=all`) qualify too.
- Media lists, feeds and the sitemap are not affected.

### Builder's call: project the named fields in SQL

Today a list runs `SELECT * FROM entries …`, and `fields` only trims the response. A product row carries ~2.2 KB of `data`, so a 1,000-entry page would move ~2.2 MB from D1 into the Worker and `JSON.parse` all of it to return ~330 KB. With `fields`, the page statement selects the entry columns plus only the named data keys:

```sql
SELECT id, collection_id, slug, status, created_at, updated_at, published_at, unpublish_at, created_by, updated_by,
       review_requested_at, deleted_at,
       json_object('title', data -> '$.title', 'code', data -> '$.code', 'price', data -> '$.price') AS data
FROM entries WHERE … ORDER BY … LIMIT 1001 OFFSET ?
```

- Only names that are fields of the collection go into the SQL. They match `FIELD_NAME_RE`, as in every `json_extract` the query builder already writes. Names that are not fields are dropped, as the response drops them today.
- **Controller's call: absent keys are dropped in JS, at the top level only.** `json_object` gives `null` for a key the entry does not have. After parsing, the Worker drops the **top-level** keys whose value is `null`, before shaping.
  - This matches the full row: `validateData` never stores a top-level `null`, so a top-level `null` in the projection always means "absent".
  - Nested values are kept exactly, including a `null` inside a `json` field (`{"a": null}`).
  - `json_patch('{}', …)` is not used. It is an RFC 7396 merge, which removes nulls at every depth and so would turn `{"a": null}` into `{}`.
- The builder pins with a test that the presented page is byte-identical with and without the projection. The test covers strings, numbers, booleans, arrays, objects, a `json` field holding a nested `null`, image and file ids, reference ids, a `list` field, and absent fields. If SQLite does not keep `->` values as JSON inside `json_object`, wrap them in `json()`.
- More than 63 named fields (the 127-argument limit), or a projection that cannot be made identical, falls back to full rows.
- The projection applies to every `fields` request, at any limit. It does not change rows read, because D1 bills rows, not bytes. It cuts the bytes, the parse time and the memory.

### Size and CPU (estimates; the acceptance run measures them)

- **Response:** with `fields=title,code,price`, an item is about 330 bytes (`id`, `slug`, `status`, four dates, `data`, empty `html`), so ~330 KB per 1,000 and ~870 KB for 2,630 (today 2.5 MB). Public reads already carry a weak `ETag` (SHA-1 of the body, cache.ts) and `public, max-age=60`. femtocms does not compress responses itself (**Builder's call:** Cloudflare's edge compresses JSON for clients that accept it, and the Worker spends no CPU on that). The acceptance run records `Content-Encoding` and the bytes on the wire.
- **Worker CPU per 1,000-entry page:** with full rows, roughly 10–20 ms (D1 result decoding plus `JSON.parse` of ~2.2 MB, shaping, `JSON.stringify`, SHA-1). With the projection, roughly 2–5 ms. Without the projection a Free site would often exceed 10 ms. That is the reason for the projection.
- **Rows read:** about `offset + limit + 1` per page (index walk), so 3 pages of 2,630 read ~5,600 rows instead of ~38,000 for 27 pages.

### Approaches considered

- **`fields` raises the cap (chosen by the owner).** It needs no new endpoint, and asking for fewer fields is the natural price for a bigger page.
- **A separate export endpoint (`/api/<c>/all`, streamed NDJSON).** Rejected: a second read API to document and cache, with the same CPU and result-size limits once it is used.
- **Keyset (cursor) paging.** Rejected for now (0.16.0 non-goal). It removes the `OFFSET` walk but not the request count, which is the problem.
- **Refusing `limit` above the maximum (`bad_request`).** Rejected; see "lowered, not refused" above.

### Wording

- HTTP list parameters: "`limit` (default 10, max 100; up to 1,000 when `fields` is given, names no Markdown field and `expand` is not used. A larger limit is lowered to the maximum; the response's `limit` says what was used)".
- MCP `list_entries` `limit`: "Page size. 1–100, or 1–1000 with `fields` that name no Markdown field and no `expand`. Default 10. A page of 1,000 is about 300 KB of text: ask for 1,000 only to read a whole collection, and only the fields you need."
- CLI `entries list --limit`: "Number of items (default 10, max 100; up to 1000 with --fields, without Markdown fields or --expand)".
- "Reading a whole collection" (docs/reference.md): the loop asks `limit=1000` with `fields` and advances by `page.items.length`:

  ```js
  for (let offset = 0; ; ) {
    const page = await (await fetch(`${base}/api/${collection}?fields=${fields}&limit=1000&offset=${offset}`)).json();
    items.push(...page.items);
    if (!page.hasMore) return items;
    offset += page.items.length;
  }
  ```

## Item 2: `POST /api/<collection>/batch`

### Request

```http
POST /api/products/batch
Content-Type: application/json

{ "items": [
  { "id": "e_0001abcd0001", "data": { "price": 1030 } },
  { "slug": "p-2001", "data": { "title": "New product", "code": "P-2001", "price": 500 }, "status": "published" },
  { "slug": "p-0007", "data": { "price": 2060 }, "status": "published", "publishedAt": "2027-01-01T09:00:00+09:00" }
] }
```

- `items`: 1 to 100 objects (owner). Each item has:
  - `id` **or** `slug`, naming its entry. With `id`, the entry with that id must exist (`not_found` otherwise) and a `slug` in the item sets its slug, as `PATCH` does (`null` clears it). Without `id`, `slug` is the key: the live entry holding that slug now is updated, and when no entry holds it, a new entry is created with it (upsert, owner). Former slugs are not resolved, because writes never resolve them; a slug that is only a former slug creates a new entry, which then holds it.
  - `data`: the same meaning as the single write. For an existing entry it is **merged** like `PATCH` / `update_entry`: a shallow merge over the stored data (`{ ...stored, ...data }`), where `null` clears a field and fields not sent are kept. For a new entry it is the data of `POST`, with defaults applied.
  - `status` (`"draft"` | `"published"`), optional, as in `PUT` on a single collection (the existing model). On a new entry it is the created status (default draft). On an existing entry, `"published"` on a draft publishes it, exactly as `publish_entry` does: required fields enforced, `publishedAt` = the item's, else the stored one, else now; a future time schedules it; an `unpublishAt` that has passed is refused; a review request is cleared. `"draft"` on a published entry unpublishes it, keeping its dates. The same status as now, or none, changes nothing about the status.
  - `publishedAt`, `unpublishAt`: as `POST` and `PATCH`, with the same window rules (`unpublishAt` later than `publishedAt`; a published entry cannot lose its publish time).
- **Controller's call: an item with both `data` and a status change is one save.** Examples are `{ id, data: { price }, status: "published" }` on a draft, or a data change with `"draft"` on a published entry. Single writes have no one call to copy here: they take two (PATCH, then publish or unpublish), which keep two revisions. A combined item works like this:
  - `data` is merged over the stored data as PATCH merges it.
  - The merged data is validated once, against the **resulting** status. Required fields are enforced when the result is published, as a publish would enforce them, and not when it is a draft.
  - The status change then applies its own rules: the publish time default, the window and the passed-`unpublishAt` checks, the cleared review flag, the kept dates on unpublish.
  - It writes one UPDATE and **one revision** (of the entry as it was).
  - Errors come in PATCH order (slug and dates, the patch's types and references, the merged data, unique values), then the publish checks.

  Reason: one item is one change, and a revision in between would hold a half-applied state that nobody saved on purpose. Two saves would also double the rows written.
- **Builder's call: an item with neither `id` nor `slug` is refused.** Every item then names its entry, so the same batch sent twice never creates anything twice. That makes resending safe after a lost answer.
- **Builder's call: unknown item properties are refused** (`items[3].stauts`). The single routes ignore unknown keys, but a misspelt key in a bulk write would silently do nothing on 100 entries.
- **Builder's call: the body is capped at 10 MB** (`payload_too_large`, checked on `Content-Length` before it is read, and again on the text). The Worker holds the text, the parsed items, the merged data and the bound values at once, and D1 documents no batch payload size. 100 entries of 100 KB still fit.
- **`single` collections are refused** (owner's "probably"): `bad_request`, `Collection "<name>" is a single collection, so batch cannot be used`, hint `For a single collection, use PUT /api/<name>.`

### Answer

`200` with the items in request order:

```json
{
  "items": [
    { "id": "e_0001abcd0001", "slug": "p-0001", "result": "updated", "status": "published" },
    { "id": "e_7f3k2m9q1x0a", "slug": "p-2001", "result": "created", "status": "published" },
    { "id": "e_0007abcd0007", "slug": "p-0007", "result": "unchanged", "status": "published" }
  ],
  "warnings": ["items[1] (p-2001): data.maker points at e_…, which the public cannot see (draft), so public pages show nothing for it."]
}
```

- `result` is `created`, `updated` or `unchanged`. **Builder's call: an item that changes nothing is not written** (no UPDATE, no revision, `updatedAt` stays). A single `PATCH` that changes nothing still rewrites `updatedAt`. Skipping the write makes a resend cost no row writes and lets the answer show what really changed.
- `warnings`: the same texts single writes give (draft references, `draftRefWarnings`), prefixed with `items[<i>] (<slug or id>): `. **Builder's call:** a top-level `warnings` array is what the CLI already prints to stderr (`Warning: …`, cli/src/output.ts). They are computed against the state *after* the batch, so a reference to an entry that the same batch publishes does not warn.
- No full entries come back, so nothing is read after the write (the owner's shape). `entries list` or `get_entry` shows them.

### All or nothing

Every item is checked before anything is written. If any item fails, nothing is written and the answer is one error:

```json
{ "error": {
  "code": "validation_failed",
  "message": "2 of 100 items cannot be saved, so nothing was saved",
  "hint": "Fix the items listed in error.items (index counts from 0) and send the whole batch again.",
  "issues": [
    { "path": "items[3].data.price", "message": "must be a number", "expected": "number", "received": "12,00" },
    { "path": "items[7]", "message": "A contributor cannot change what is published. Ask an editor, manager or admin to change it." }
  ],
  "items": [
    { "index": 3, "code": "validation_failed", "message": "Invalid input", "issues": [ … ] },
    { "index": 7, "code": "forbidden", "message": "Editing a published entry requires the editor, manager or admin role",
      "hint": "A contributor cannot change what is published. Ask an editor, manager or admin to change it." }
  ]
} }
```

- `items` holds, per failing item, exactly the error a single write would give (code, message, issues, hint), so an AI reads it as it reads single errors. `issues` is the same problems flattened with `items[<i>].` in front of each path, for clients that read only `issues`. The HTTP status is 400 whatever the item codes are. **Builder's call:** one fixed status and code for "items failed"; the per-item codes are inside.
- Errors about the batch itself come back as they do now, before any item is looked at: no key or a reader key (`forbidden`, as `assertStaff`), unknown collection, `single` collection, bad body, item count, size.
- Item checks, in the order a single write makes them (so the same input gives the same message): permission, then target (`not_found`), slug and dates, data, references, unique values. In addition:
  - the same entry named twice (by id, by slug, or by both): every such item gets `bad_request` `The batch names this entry more than once (items[2], items[7])`, hint `Put the changes into one item.`;
  - the same slug, or the same value of a `unique` field, in two items: both get the unique issue, `already used by another item of this batch (items[4])`;
  - a slug or unique value that another entry holds now is refused, even if the same batch moves it away from that entry. **Builder's call:** the write applies items in order, so a swap would fail inside the D1 batch. The hint says to do it in two batches, through a temporary value. Swaps are rare in bulk edits;
  - a slug held by an entry in the trash gets the existing `conflict` text and hint ("That slug is used by an entry in the trash…").

### Permissions (owner: identical to single writes)

`assertStaff` for the batch; then, per item, the rule of the single write it stands for. Creating a draft needs a contributor, creating it published an editor (`assertCanCreate`). An update needs `assertCanEdit` on the entry as it is now (a contributor only for their own drafts). A status change needs `assertCanPublish`. An upsert that finds an existing entry is an edit of that entry. One forbidden item refuses the whole batch, so no partial "what I was allowed to do" happens.

### Write path

Three sequential D1 round trips, like a single write since 0.15:

1. **One read batch:** the caller's key (`callerCtx`), the collection, and the target rows (by id: `id IN json_each(?)`; by slug: `slug IN json_each(?)`, the trash included, so the item can be told why), as two statements, each served by an index. The body has been parsed before this, after the size check.
2. **One check batch:** the lookups for every item's references and media (`lookupStatements`, JSON arrays, one statement each), and **one unique statement per unique field** for all items' values at once (`json_extract(e.data, '$.<f>') IN (SELECT value FROM json_each(?))`, which must plan onto `entries_unique_<f>`, pinned with `EXPLAIN QUERY PLAN`). Not one statement per item.
3. **One write batch,** in item order: per update, the revision INSERT (when the content changes) and the guarded UPDATE, the same SQL as `saveRow`; per create, the guarded INSERT; per slug change, `formerSlugStatements`; then **one** prune statement for all updated ids (`pruneStatement` already takes a list). No saved-row SELECTs: the answer is built from what was written.

**Builder's call: share the code.** Single writes and the batch go through one per-item planner (target and role checks, parse, validate, merge, `persistable`, windows, refs, unique values, the `Change`) and one statement builder. The single routes keep their behaviour, including their own answers, and parity tests run the same inputs through both. Two copies of the write rules would drift.

**Guards must abort the whole batch.** A guarded statement that matches no row does not fail, and D1 rolls a batch back only when a statement fails. So each guarded write must *fail* when its guard does not hold. For example, write `CASE WHEN <guard> THEN ? ELSE NULL END` into the NOT NULL `data` column, or add an asserting statement after each write that fails when `changes() = 0` (`SELECT json(CASE WHEN changes() = 0 THEN 'x' ELSE '0' END)`). The mechanism is the builder's. It must be proven on miniflare and on real D1 (acceptance step 5) that a guard failing at item 99 leaves items 0–98 unwritten. When the batch fails this way, the Worker reads the target rows once more to name the changed items, and answers `409 conflict`: `An entry changed while the batch was being saved, so nothing was saved`, hint `Read the entries again and send the batch again.`, with `items` when it can tell which. A slug or unique value taken by another write in between gives the same kind of 409 through the UNIQUE constraint or the unique guard.

**Statements per 100 items:** at most ~3 per updated item, plus one prune statement and up to 2 per slug change. That is ~300–500 statements, under 2 KB of SQL and under ~25 bound values each, sent as one D1 query.

**Cost estimates (acceptance measures them):**
- Rows written: ~8 per changed entry (0.16 acceptance: entry, index rows, revision), so ~800 per 100-item batch, and ~21,000 for all 2,630 products: a fifth of a Workers Free day. Unchanged items write nothing.
- Rows read: ~targets + unique index probes + lookups + the revisions being pruned (~25 per entry), ~3,000–4,000 per batch.
- CPU: ~3–8 ms for 100 products of 2.2 KB (JSON parse of the body, two validations and a content comparison per update, statement building).
- Wall time: 3 round trips plus a heavier write batch, ~0.3–1 s, against ~100 × 0.4 s for single writes.

**Scheduled and expiring entries:** an item may schedule (`status: "published"` with a future `publishedAt`) or set `unpublishAt`. The rules and errors are the single write's. The rebuild webhook needs nothing new: every write moves `entries.updated_at`, which the change signature reads (webhook.ts), so a batch is one change and sends at most one webhook.

**References:** checked per item against one lookup, as in single writes. An item cannot reference an entry the same batch creates, because its id is not known yet. The docs say to send such entries in an earlier batch.

### Busy database (0.15 semantics)

- A transient D1 error in round trip 1 or 2 is `503 unavailable` with `retrySafe: true` (nothing was sent that writes, `guardedDb`). In the write batch it is `retrySafe: false`, as for every write. The batch adds to the hint: `The batch may have been saved. Sending the same batch again is safe: each item names its entry by id or slug, and items already saved come back unchanged.`
- **Builder's call:** the CLI's `entries batch` resends a 503 up to 3 times even when `retrySafe` is false, because a resent batch cannot create twice or change twice. Other writes keep 0.15's rule.
- `limit_exceeded` (429) is never retried, as before.

### MCP: `save_entries`

- Input `{ collection, items }` with the item schema above. `status` is in the schema only for roles that may publish, as with `create_entry`.
- `annotations: { destructiveHint: true }`. **Builder's call:** one call changes up to 100 entries, published ones included, and has no single undo: revisions are per entry. A client confirmation costs little.
- Description: "Create or update up to 100 entries of a list collection in one call. Each item names its entry by id or by slug; a slug no entry holds creates a new entry with it. data is merged into the existing data like update_entry (null clears a field). status \"published\" publishes, \"draft\" unpublishes. All or nothing: if any item is invalid or not allowed, nothing is saved and error.items lists each problem; fix them and send the whole batch again. Sending the same batch again is safe. For changes to many entries, read them with list_entries (fields, limit up to 1000), then save in batches of 100."
- Instructions: the approval rule stays. Publishing many entries with `status` needs the owner's approval as `publish_entry` does.
- Answer: the HTTP answer.

### CLI: `entries batch <collection> --file <items.json>`

- **Builder's call: the file is a JSON array of items** (`-` reads stdin). It has the same shape as `items` in the HTTP body, and `entries list --json | jq '[.items[] | {id, data: {price: (.data.price * 1.03 | round)}}]'` produces it. JSONL would be a second format.
- **Builder's call: a file of more than 100 items is sent in batches of 100, one after another,** with a line per batch (`Saved items 1–100: 0 created, 98 updated, 2 unchanged`) and a total. When a batch fails, the CLI stops and prints the failing items numbered by their place in the file, with id or slug and message. It then prints `Items 1–<n> were saved; nothing from item <n+1> on. Fix the file and run the same command again: items already saved come back unchanged.` and exits 1. Splitting is what every caller with a big file needs, and resending is safe. Batches go one at a time, not in parallel, to keep D1 from overload (the 0.15 report).
- `--json` prints `{ items, warnings }` for the whole file; warnings also go to stderr, as now.

### Approaches considered

- **One request, all or nothing (chosen by the owner).** An AI can fix and resend without working out what was saved, the reasoning of 0.15's `media delete`. It needs guards that abort the batch.
- **One request, per-item success.** Rejected: the answer becomes a partial state the AI must reconcile, and the request holds the same work.
- **Parallel single writes (or JSON-RPC batches on `/mcp`).** Rejected: still one HTTP request (or tool call) and 3 round trips per entry, and parallel writers overloaded D1 in 0.15.
- **A server-side bulk expression ("price × 1.03 where category = x").** Rejected: a query language to design and explain, and an AI computes the new values better. It is not what "add only what an AI cannot reproduce" leaves room for.
- **Separate code for the batch.** Rejected (see "share the code").

## Item 3: "action needed" notes at the end of `upgrade`

### Decision (owner)

The package ships a small machine-readable list of the notes that need action, per version. At the end of `upgrade`, the CLI prints the notes of every version after the one production ran and up to the one it just deployed.

### Format: `cli/assets/upgrade-notes.json`

```json
{
  "format": 1,
  "from": "0.6.0",
  "notes": [
    { "version": "0.16.0", "render": true, "php": false,
      "text": "Upgrade `femtocms/render` together with the Worker: an older renderer loses \"Load more\", because it waits for `total`. Scripts that read `total` ask for it with `?total=1`." },
    { "version": "0.17.0", "render": false, "php": false,
      "text": "Use the 0.17 CLI with a 0.17 site: 0.16 and older refuse its database. Scripts that pass `--confirm` to `trash empty` must drop it." }
  ]
}
```

- `render: true` means sites that use `femtocms/render` must upgrade it to this version or later.
- `php: true` (**Controller's call**) means sites served by `femtocms php` must generate their files again with this version and upload them. PHP hosting has the same "your copy is outside the Worker" problem as `femtocms/render`: `femtocms.php` and `.htaccess` live on the PHP host, and `upgrade` cannot reach them.
- **Builder's call: a JSON file in `cli/assets/`,** which the package already ships, imported by the CLI so it is also bundled. Other tools, and an AI reading `node_modules/femtocms`, can use it without running anything.
- **Backfilled from 0.6.0** (Builder's call), the oldest database `upgrade` accepts, so every upgrade path is covered. A note prints only for versions after the one production ran, so a 0.6.0 note could only print when that version is unknown; 0.6.0 has none.
- **Controller's call: the backfill comes from an audit of every section of every release** ("Added", "Changed", "Removed", "Fixed" and the release text), not only "Changed" and "Removed". Several actions an existing site must take sit in "Fixed" or "Added", two of them security fixes. The chosen notes are below. The builder confirms each against the CHANGELOG and may tighten the wording, but adds or drops a note only with a ledger ruling. 0.18.0 itself needs no note: nothing that worked stops working.

| Version | Note (gist; the text is written with the CHANGELOG section) | render | php |
|---|---|---|---|
| 0.8.0 | `webhook` became a reserved collection name: a collection named `webhook` is shadowed by `/api/webhook`; move its content to a collection with another name. | | |
| 0.10.0 | `render` became a reserved collection name: a collection named `render` can no longer get new entries (`POST /api/render` is the render endpoint); move its content to a collection with another name. | | |
| 0.11.0 | `femtocms/render`: a list request's `filter` is now `[parameter, value]` pairs and the request has `empty`; code that builds a `RenderRequest` for the loader itself must change. | yes | |
| 0.12.0 | Regenerate `femtocms.php` (`femtocms php --out <dir>`) so former-slug `301`s reach visitors. | | yes |
| 0.12.3 | Security: the `.htaccess` for PHP hosting must deny `.femtocms`. Run `femtocms php --out <dir>` again and merge the new line from `.htaccess.femtocms` (`RewriteRule (^\|/)\.femtocms(/\|$) - [F,NC]`), and never upload `.femtocms/`. | | yes |
| 0.14.0 | Image fields take images only: change the fields `upgrade` lists to `file` (no entry data changes). | | |
| 0.15.0 | `media delete` and `DELETE /api/media/<id>` refuse media that entries use: scripts that relied on the old behaviour pass `--force` (`?force=1`). MCP `delete_media` with `id` answers `{ trashed: [id] }`. | | |
| 0.16.0 | Upgrade `femtocms/render` together with the Worker (it waits for `total` and loses "Load more"); scripts that read `total` ask with `?total=1`. | yes | |
| 0.17.0 | Use the 0.17 CLI with a 0.17 site (0.16 and older refuse its database); scripts that pass `--confirm` to `trash empty` must drop it. | | |
| 0.17.1 | Security: if you moved a local site into production by hand (`export`, then `import`), revoke the local owner key there (`femtocms keys list`, then `femtocms keys revoke <id>`; its prefix matches the start of the key `femtocms dev` prints). | | |

  Read and left out: 0.7.0, 0.9.0, 0.10.1, 0.11.1, 0.12.1, 0.12.2 and 0.13.0 (fixes and additions that need nothing from an existing site), and the 0.16.0 index build (`upgrade` warns about it itself).

### CHANGELOG stays the source

- A release that needs action gets a `### Action needed` section first under its heading. Its bullets are the notes' texts, word for word; details stay in "Changed".
- **Test `upgrade notes match the CHANGELOG`** (cli/test/upgrade-notes.test.ts) parses CHANGELOG.md. For every version, the `### Action needed` bullets equal the notes of that version, in order, and every note's version has a heading. A note is `render: true` exactly when its text names `` `femtocms/render` ``, and `php: true` exactly when it names `femtocms php`. The versions are valid `x.y.z` and sorted. The test fails the gate (`npm test`) when either side is edited alone.
- **Approaches considered:**
  - Parse CHANGELOG.md at run time and ship it in the package. Rejected: parsing prose at run time, and the render flag would need markup in the prose.
  - The Worker reports what changed. Rejected: an old Worker cannot know what a later release breaks.
  - Fetch the notes from GitHub or npm during `upgrade`. Rejected: a network dependency, and the notes belong to the package being installed.

### Where the old version comes from

- At the start of `upgrade`, before any migration, the CLI reads `GET <profile url>/api` (no key needed) and takes `version`. This is the version of the Worker that production runs, which is the one that matters for both the API and `femtocms/render`.
- Notes are those with `from < version ≤ to`, where `to` is the package version, compared as `x.y.z` numbers.
- **Builder's call: when the version cannot be read** (no answer, no `version`, not `x.y.z`), the CLI prints every note, under `Could not read the version production ran before this upgrade; these notes cover every release from 0.6.0:`. Reading a note too many costs less than missing one.
- `from ≥ to` (running `upgrade` again, or an older package) prints nothing.
- **Builder's call: `deploy` prints the notes too** when it updates an existing production, because a second `deploy` replaces the Worker just as `upgrade` does. **Controller's call:** `deploy` prints them **only when production answered `GET /api` with a version** before migrating. When it does not answer (a first deploy, or a saved profile whose production was destroyed), `deploy` prints nothing: the unknown-version fallback would show every note since 0.6.0 for a brand-new site. `upgrade` keeps printing every note when the version cannot be read, because there production always exists.
- Advice only: nothing in reading or printing the notes can fail the command (the rule of `reportImageFieldIssues`).

### What is printed

After `Updated: <url>`:

```
Action needed (production ran 0.15.0, now 0.18.0):
  0.16.0  Upgrade `femtocms/render` together with the Worker: an older renderer loses "Load more", … [femtocms/render]
  0.17.0  Use the 0.17 CLI with a 0.17 site: 0.16 and older refuse its database. …
  0.17.1  Security: if you moved a local site into production by hand (export, then import), revoke the local owner key there …
A site that uses femtocms/render (your own Worker or Astro project) must be upgraded too: npm install femtocms@0.18.0 there, then deploy it.
```

The render line is printed only when a printed note has `render: true`. When a printed note has `php: true`, a closing line of its own follows: `A site served by femtocms php (PHP hosting) must be generated again: run femtocms php --out <dir> with this version, merge .htaccess.femtocms into your .htaccess, and upload femtocms.php and .htaccess.` With no notes, nothing is printed. **Builder's call:** the CLI does not look into the current folder's `package.json`, because a site's own Worker usually lives in another repository.

`--json`: `upgrade` already prints `{ url }`. It becomes `{ url, from, to, actionNeeded }` (`from`: the version read, or null; `actionNeeded`: the notes printed, as `{ version, text, render, php }`, `[]` when none). The text lines go to stderr, as every `upgrade` log line does with `--json`.

## Tests (names and key assertions)

Worker (`worker/test/`):

- query.test.ts:
  - `limit up to 1000 with fields`: `buildListQuery` with `limit: 1000, fields: ["title"]` gives `LIMIT 1001` and `limit: 1000`, and `limit: 5000` gives 1,000.
  - `limit stays 100 without qualifying fields`: no `fields`, `fields` naming a markdown field, or `expand` give `limit: 100`; `fields: []` qualifies.
- present.test.ts `the projection presents the same page`: a collection with every field type, entries with absent fields, a `list` of images, and a `json` field holding a nested `null` (`{"a": null, "b": [null]}`). The presented items with projection equal those from full rows, at limits 10 and 1,000. Names that are not fields never reach the SQL (a name with a quote is dropped).
- list-order.test.ts `pages of 1000 equal pages of 100`: 2,500 entries, 600 of them sharing one `publishedAt`, for the default order and `sort=-publishedAt`. The ids of 3 pages of 1,000 equal those of 25 pages of 100; `hasMore` is false only on the last page.
- http.test.ts:
  - `public list with fields and limit=1000`: 1,000 items, `hasMore`, a weak `ETag`, `public, max-age=60`, and 304 on `If-None-Match`.
  - `limit=1000 without fields answers limit 100`.
- rows-read.test.ts `whole collection in pages of 1000`: reading 3,000 entries reads at most ~1.1 × (sum of offset + limit + 1) rows; the bound is recorded locally.
- mcp.test.ts `list_entries accepts limit 1000 with fields`.
- batch.test.ts (new):
  - `creates and updates in one call`: `result` per item in request order, stored data and slugs, `createdBy` the caller.
  - `upsert by slug`: an absent slug creates, a present one updates, a slug that is only a former slug creates and takes it, a slug held by a trashed entry is `conflict`.
  - `resending the same batch changes nothing`: every item `unchanged`, no new revision, `updatedAt` kept, rows written 0.
  - `merge equals PATCH` (parity): the same patch through PATCH and through the batch on twin entries gives equal data, revisions and errors. The same for create vs POST, publish vs `publish_entry`, unpublish vs `unpublish_entry`.
  - `data and status in one item` (Controller's call): a combined item ends in the same entry state as PATCH then publish (data, status, dates, review flag), but with **one** revision instead of two. A required field missing from the merged data fails a combined publish item and not a combined draft item. A combined `"draft"` item on a published entry equals PATCH then unpublish, with one revision. Errors come in PATCH order, then the publish checks.
  - `one invalid item saves nothing`: entries, revisions, former slugs and `MAX(updated_at)` are unchanged; `error.items[0].index` is right; `issues` paths start with `items[<i>]`; the status is 400.
  - `permissions per item`: a contributor saves own drafts. Another's draft, a published entry, or `status: "published"` refuses the whole batch with `forbidden` in `items`. A reader is `forbidden` before the collection is named.
  - `unique values`: a duplicate inside the batch flags both items; a value another entry holds is flagged; a swap is refused with the two-batch hint; the per-field statement uses `entries_unique_<f>` (`EXPLAIN QUERY PLAN`).
  - `the same entry twice`, `neither id nor slug`, `unknown item property`, `0 and 101 items`, `single collection refused`, `body over 10 MB`.
  - `publish and schedule through status`: required fields enforced, a future `publishedAt` hidden from the public until then, a passed `unpublishAt` refused, the review flag cleared, `"draft"` unpublishes and keeps the dates.
  - `references`: a missing reference is an item issue; a draft reference warns with the `items[i]` prefix; a reference to an entry the same batch publishes does not warn.
  - `a change between check and write saves nothing`: a db proxy runs a concurrent UPDATE (and, separately, takes a unique value) before the write batch. The answer is 409, and none of the 100 items is written. The same test runs on miniflare in CI; real D1 is acceptance step 5.
  - `the webhook sees one change`: a tick after a 100-item batch sends one POST.
- round-trips.test.ts `a batch of 100 makes 3 round trips`.
- d1.test.ts `batch 503 retrySafe`: a transient error in the check batch gives `retrySafe: true`, in the write batch `false`, with the batch hint.

CLI (`cli/test/`):

- commands.test.ts `entries batch splits a file into batches of 100`: a 250-item file makes 3 requests of 100, 100 and 50. A failure in the second stops there and prints file-numbered items and the "run the same command again" line, with exit 1. `-` reads stdin. A file that is not a JSON array is an error before any request.
- client.test.ts `entries batch resends a 503 even when retrySafe is false` (up to 3 times); other writes do not.
- upgrade-notes.test.ts:
  - `upgrade notes match the CHANGELOG` (above).
  - `notes between two versions`: 0.15.0 → 0.18.0 gives 0.16.0, 0.17.0 and 0.17.1; 0.11.1 → 0.18.0 includes 0.12.0 and 0.12.3 with `php: true`; 0.18.0 → 0.18.0 gives none; an unknown version gives all, with the line.
- deploy.test.ts `upgrade prints action needed after Updated`: a fake `/api` answering 0.15.0 gives the 0.16.0, 0.17.0 and 0.17.1 lines and the render line; one answering 0.11.0 also gives the php line; with `--json`, `from`, `to` and `actionNeeded`; an `/api` that fails still upgrades and prints every note.
- deploy.test.ts `deploy prints notes only when production answered a version`: a saved profile whose `/api` answers 0.16.0 prints the 0.17.0 and 0.17.1 lines; a first deploy, or a profile whose `/api` fails, prints no notes and no "could not read" line.

Gate: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Docs and CHANGELOG

- docs/reference.md:
  - "Reading a whole collection": the loop above, the 1,000 rule, and why it is cheaper (fewer requests and fewer rows read).
  - HTTP API: the list-parameter wording; `POST /api/:collection/batch` in the Entries line, with its body, answer and error.
  - A new "Saving many entries at once" subsection under "Entries, drafts and publishing": targets, merge, `status`, all or nothing, resend safety, unchanged items, no references to entries of the same batch, rows written per entry (Free: 100,000 a day).
  - MCP table: `save_entries` under Entries, all roles, with the destructive hint noted.
  - CLI table: `entries batch`, and the `entries list --limit` text.
  - "Upgrade": the notes, `--json`, and what to do about `femtocms/render`.
- README: `entries batch` in the commands table; one sentence that `upgrade` prints what else to change.
- CLI guide and MCP instructions: one line for bulk changes ("read with `fields` and `limit` up to 1000, change, save with `entries batch` / `save_entries` in batches of 100").
- CHANGELOG 0.18.0:
  - "Added": the 1,000 limit with `fields`, the batch endpoint with `save_entries` and `entries batch`, and the upgrade notes.
  - "Changed": lists with `fields` read only the named fields from D1.
  - No "Action needed" for 0.18.0. The backfilled `### Action needed` sections go into the earlier releases, and the test keeps them in step with the JSON.

## Acceptance on real Cloudflare (controller, after the final review)

Throwaway site `femtocms-accept018-<suffix>` only; `femtocms-site` and `daiwa-cms` untouched. Record the date, the region of D1, and where the client runs.

1. `npx femtocms@0.15.0 deploy --name femtocms-accept018-<suffix>`, then seed ~3,000 entries with `d1 execute --remote`: 2,630 products of ~2.2 KB (`title`, `code` unique, `price`, `category`, `photo`, `body` Markdown) and ~370 news posts.
2. `upgrade` with the branch build. Check that `Action needed (production ran 0.15.0, now 0.18.0)` lists 0.16.0, 0.17.0 and 0.17.1 with the render line and no php line, and that `--json` (a second run prints nothing) has `from`, `to` and `actionNeeded`. Record the migration's rows written.
3. Reads, public, no key, 5 times each with a changing unrelated query parameter:
   - `?fields=title,code,price&limit=1000&offset=0|1000|2000` vs the 0.17 pattern `limit=100` × 27;
   - `?fields=title,body&limit=1000` (answers `limit: 100`).

   Record per request: wall time, bytes uncompressed and on the wire (`Accept-Encoding: gzip, br`; `Content-Encoding`), rows read (D1 insights or `meta.rows_read`), and Worker CPU time (Workers Logs or tail, `cpuTime`). Expected: 3 requests in total well under the 2.9–4.2 s of 27; ~870 KB uncompressed in total; ~5,600 rows; CPU per 1,000-entry page under 10 ms. Report it to the owner if it is above.
4. Writes, owner key: 100 single `PATCH`es of `price` (sequential) vs one 100-item batch on another 100 products. Record wall time, rows read and written, CPU, and errors for each. Then all 2,630 prices +3 % through `entries batch --file` (27 requests): wall time, rows written, errors; every price checked, and revisions grown by 2,630. Run the same file again: all `unchanged`, ~0 rows written.
5. All or nothing on real D1:
   - a batch whose item 57 is invalid writes nothing (count revisions, `MAX(updated_at)`);
   - a batch whose guard fails at item 99 writes nothing (change item 99's entry between check and write with a debug delay, or by a parallel single write in a loop until it lands);
   - a batch with a duplicate slug of another entry gives 409 and writes nothing.
6. Load: 4 `entries batch` runs in parallel on disjoint products. Record 503s and whether the CLI's resend finished them; expected: no lost or doubled writes.
7. Size: a 100-item create batch near the 10 MB cap succeeds, or fails with a clear error that is recorded (it settles whether the cap must be lower).
8. Webhook: set a receiver, run one 100-item batch, check exactly one POST.
9. `femtocms destroy --confirm femtocms-accept018-<suffix>`, then check that the Worker, D1 and R2 are gone.

## Left to the builder

- The guard mechanism that aborts the D1 batch (proven on real D1).
- The planner's API and how the single routes use it.
- The exact projection SQL (`->` or `json()`).
- The CLI's output layout.
- The backfilled notes' texts (checked against the CHANGELOG).
- Test file placement.

Rulings go in the plan's ledger.
