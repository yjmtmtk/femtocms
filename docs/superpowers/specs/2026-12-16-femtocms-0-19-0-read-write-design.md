# femtocms 0.19.0 design: read a collection in few requests, write many entries in one, Markdown HTML on request, say what an upgrade needs

Date: 2026-12-16, revised 2026-12-17. Status: **final, for the builder.** The owner answered the last two questions on 2026-12-17 ("Owner answers", at the end), then replaced the page budget with plan-based caps the same day (below). This design was first written as 0.18.0. The Markdown renderer swap then shipped as 0.18.0, so this work is 0.19.0.

- Decisions marked **(owner)** are the owner's and final.
- **Builder's call** marks a decision made in this design, with its reason. The builder may change one only with a ruling in the plan's ledger.
- **Controller's call** marks the controller's rulings on an earlier builder check. They stand unless an owner decision below replaces them.
- The appendix [2026-12-16-femtocms-0-19-0-ai-misreading-check.md](2026-12-16-femtocms-0-19-0-ai-misreading-check.md) keeps a draft of the user-facing rules and a blind read of it by another AI. "AI-misreading check" below says how each of its points is handled.

## Revision 2026-12-17: plan-based caps (owner)

The owner replaced the page budget with caps that depend only on the site's Cloudflare Workers plan. This decision is final and every section below follows it.

| | Workers Free | Workers Paid |
|---|---|---|
| list `limit` max (entry lists) | 100 | 1,000 |
| batch write items max | 100 | 1,000 |

- **2026-12-17, Free batch max 25 after measurement** (owner): on real Workers a 100-item batch of 2.2 KB products took p50 20 ms CPU, over Workers Free's 10 ms, so the Free batch max is 25 (Paid stays 1,000; the Free list max stays 100). Where this spec says 100 for a Free batch, read 25.

- **No page budget.** The server never shortens a page by weight, and nothing depends on `fields` or `html`. Every page holds exactly `limit` items, except the last. `hasMore` always comes, and `nextOffset` comes when there is more (AI-friendly: one loop works everywhere).
- A `limit` above the site's max is lowered to the max, as today. A batch above the max is refused, with a hint naming the site's max.
- **Embeds get no short pages any more,** so the embed and `femtocms/render` fill-up ("ask again until `data-limit`") is removed. Embeds still send `html=1` and keep their own clamp of 100.
- **The site knows its plan; callers never pass one.** `deploy` and `upgrade` detect the plan and store it as a Worker setting; `--plan free|paid` overrides. `upgrade` detects again every time, which covers a downgrade. A failed detection, and a missing setting, mean Free. Only the CLI writes the setting: the HTTP API and MCP can read it but not change it. Local `dev` uses the Paid caps (item 6).
- **Callers learn the caps from the site:** `GET /api/me` reports the plan and both maxima; MCP descriptions, instructions and error hints state the site's numbers; the CLI's `entries batch` sizes its batches from the site's batch max. The reference says "100 on Workers Free, 1,000 on Workers Paid".
- The media list keeps its own max of 100 on every plan. Projecting `fields` in SQL stays, as a performance change only.
- Everything else stands: `html=1`, the on/off rule, unknown parameters refused, `"create": true`, all or nothing, the upgrade notes, and `422` for `validation_failed` (the plan's ledger ruling 1).

## Why

The same production site that drove 0.15.0 and 0.16.0 (2,897 entries, 2,630 of them products of about 2.2 KB; its own Worker renders pages with `femtocms/render`) asked for three things.

1. **Reading a whole public collection takes too many requests.** `limit` stops at 100 (`MAX_LIMIT`, worker/src/core/query.ts), so 2,630 products take 27 requests: 2.9–4.2 s and 2.5 MB. The site's Worker fetches them, and 27 fetches sit close to the 50 subrequests a Workers Free invocation may make. Each page also re-walks the pages before it: `OFFSET` visits the skipped index rows, so 27 pages of 100 read roughly 27 × 101 + 100 × (0 + 1 + … + 26) ≈ 38,000 rows to return 2,630 (estimate; the acceptance run measures it).
2. **A bulk change is thousands of requests.** "Raise every product's price by 3 %" is 2,630 single writes: about 1.4 s each on 0.14; 0.15 cut each write from 10 D1 round trips to 3, but the request count stays 2,630. An AI driving that either gives up or runs parallel writers, which is what overloaded D1 in the 0.15 report.
3. **An upgrade does not say what else must change.** 0.16.0 changed lists to `hasMore`, and a site's `femtocms/render` had to be upgraded with the Worker or it lost "Load more". Only the CHANGELOG said so; `upgrade` printed nothing.

Two more reasons came up while designing.

4. **Markdown HTML is the main CPU cost of a list.** 0.18.0 measured `GET /api/<collection>?limit=100` (entries with about 1 KB of Markdown) at 12 ms median and 25 ms p90 of CPU. That is over the 10 ms of Workers Free, and most of it is rendering HTML that API readers (AIs, scripts, search indexes) do not use. A page of 1,000 would be far over Workers Free's limit, which is why pages of 1,000 are for Workers Paid only (30 s of CPU).
5. **An AI misreads loose rules.** A blind read of the draft rules (appendix) found guesses that lead to silent harm: stopping at a short page, paging while writing, a misspelt slug that creates an entry, query parameters that are silently ignored.

## Goals

1. On Workers Paid, a public collection of ~3,000 entries is read in 3 requests of 1,000, with the same items in the same order as pages of 100. On Workers Free the page stays at 100 (as in 0.18), and each page is cheaper because it renders no Markdown unless asked.
2. The caps follow the site's Workers plan (Revision 2026-12-17). A site never serves pages or batches above its plan's caps, unless its plan changed after the last `deploy` or `upgrade`, or `--plan` names the wrong plan. A missing or unknown setting means Free. Every page holds exactly `limit` items except the last, so a reading loop never stalls.
3. A list read without `html=1` spends no CPU on Markdown.
4. Up to the site's batch max (100 on Workers Free, 1,000 on Workers Paid) entries are created or updated in one request: all of them or none, with the same validation, permissions, revisions, unique checks and warnings as single writes (an item that changes data and status together keeps one revision, see "Controller's call" under item 4). A new entry is created only when the item asks for it.
5. Every on/off query parameter follows one rule, and a query parameter a read does not know is an error, not a silent no-op.
6. `upgrade` ends with the "action needed" notes of every release between the version production ran and the one just deployed, and says when a site's `femtocms/render` must be upgraded too.
7. Measured on real Cloudflare before release: rows read and written, wall time, Worker CPU and response size, at both plans' caps (see "Acceptance").

## Non-goals (owner decided)

Number formats (`data-format`), select labels, expand field lists, `distinct`, `images.0`, computed fields, JSON-LD, `_worker.js`, `titleField`, pruning revisions. Also not in this release: a page budget (server-side shortening of heavy pages; replaced by plan-based caps on 2026-12-17), detecting the plan inside the Worker, raising the media list's limit (it stays 100), keyset or cursor paging, server-side expressions ("price × 1.03"), deleting, trashing or restoring in a batch, batches on `single` collections, an HTML option for MCP tools, and filters on text length.

## Anti-goals

- A batch that saves some items and not others, or that answers "saved" for an item that was not.
- A batch that lets a role do to one entry what the single write would refuse (a contributor changing what the public sees, above all).
- A misspelt slug in a batch that creates a stray entry.
- A large page that skips, repeats or reorders entries compared with pages of 100.
- A page with `hasMore: true` and no items, or a `nextOffset` that does not move forward.
- A page or batch above the caps of the plan the site has stored, or Paid caps on a site that has no plan setting.
- A caller that must say which plan the site is on.
- A public page that gets more than 100 entries from its embed.
- An API answer whose `data.<field>` holds HTML for a Markdown field (an AI would save it back).
- An upgrade that fails, or stops early, because of the notes. They are advice.

## Constraints

Sources: Cloudflare's D1 limits page (developers.cloudflare.com/d1/platform/limits/, read 2026-12-16), the Workers numbers already in docs/reference.md and the 0.16.0 plan, and the 0.16.0 and 0.18.0 acceptance measurements.

| Limit | Value | Where it binds here |
|---|---|---|
| D1 queries per Worker invocation | 50 Free, 1,000 Paid; **a `db.batch()` counts as one query** | The batch write is one query however many statements it holds. |
| D1 statement length | 100 KB per statement, also inside a batch | Statements stay small: values are bound, ids go in as JSON arrays (`json_each`). |
| D1 bound parameters | 100 per statement | The longest statement (guarded UPDATE) binds ~15 plus 2 per unique field. |
| SQL function arguments | 127 | `json_object` in the list projection takes 2 per field: at most 63 fields (else full rows). |
| D1 row / string | 2 MB | Unchanged; one entry's data. |
| D1 query duration | 30 s, **for the whole batch call** | A 100-item batch is a few hundred short statements (estimated tens of ms), a 1,000-item batch (Paid) a few thousand. Acceptance measures the 1,000. |
| D1 result size | 50 MB per query | A page is `limit` rows: 1,000 rows of ~50 KB of data each would reach it. See "Open points for the owner". |
| D1 daily rows | Free: 5 M read, 100,000 written | A saved entry wrote ~8 rows on 0.16 (acceptance), so updating 2,630 products writes ~21,000 rows once. |
| Workers CPU | 10 ms Free, 30 s Paid (default) | The tightest limit for a list page and for a batch on Free. This is why the caps follow the plan: Free keeps 0.18's page of 100, Paid gets 1,000. |
| Workers memory | 128 MB | Batch body capped at 10 MB on every plan (Builder's call below). |
| Subrequests | 50 per invocation on Free | The site's own Worker on Free still needs 27 fetches for 2,630 entries (pages of 100). On Paid (1,000 subrequests) it needs 3. |

Philosophy: very small; add only what an AI cannot reproduce. An AI can loop single writes, but it cannot make 2,630 requests cheap, atomic or within a subrequest budget, and it cannot know after the fact which release needed a `femtocms/render` upgrade. Nor can it know the site's Workers plan: the CLI reads that from Cloudflare at `deploy`, and the site reports it. Everything works the same in `dev` (miniflare) and on Cloudflare, except that local `dev` uses the Paid caps (item 6). PHP hosting needs no change: it renders in the Worker.

## Item 1: lists of up to 100 or 1,000, by the site's plan

### Decision (owner)

- **`limit` is 1 to the site's list max: 100 on Workers Free, 1,000 on Workers Paid** (item 6 says where the site's plan comes from). The default stays 10. A larger value is lowered to the max. This holds whatever `fields`, `expand` or `html` is.
- **Every page holds exactly `limit` items, except the last.** The server never shortens a page by weight.
- **The answer always carries `hasMore`.** When `hasMore` is true, it also carries `nextOffset` (= `offset + items.length`, which is `offset + limit`). When `hasMore` is false, there is no `nextOffset`. A loop that continues from `nextOffset` while `hasMore` is true works on both plans, and keeps working when a `limit` is lowered.

### What else holds

- **A value below 1 is raised to 1, and a non-integer is a `400`,** as today. **Builder's call:** unchanged, and no AI-check point needs it changed.
- **The response's `limit` is the limit used** (after lowering). A caller sees there that its `limit` was lowered.
- **`offset`, `total` and order work as they do now.** `total=1` still counts every match. The order ends with `id`, so pages of 1,000 hold exactly the items of pages of 100.
- **Same rule for every caller and every way in:** HTTP, MCP `list_entries`, CLI `entries list`, and the server's own rendering (site pages, `POST /api/render`, the preview page, feeds). Staff lists (`status=all`) too.
- **Pages and embeds keep their size.** `embed.js` and `femtocms/render` still clamp `data-limit` to 100 (`clampLimit`, render/core.js), which every plan allows, so a page shows `data-limit` items from one request.
- **The page statement is 0.18's:** `SELECT … FROM entries WHERE … ORDER BY … LIMIT <limit + 1> OFFSET <offset>`. The extra row tells whether more follow (`hasMore`). `total=1` keeps its own count statement in the same batch. Rows read per page are `offset + limit + 1` (index walk), as in 0.18.
- Media lists, feeds and the sitemap keep their own sizes. The media list keeps its own maximum of 100 on every plan (`media.ts` has its own constant).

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
- The projection applies to every `fields` request, at any limit. It does not change rows read, because D1 bills rows, not bytes. It is a performance change only: it cuts the bytes, the parse time and the memory, and the answer is the same.

### Size, CPU and rows (estimates; the acceptance run measures them)

- **Response:** with `fields=title,code,price`, an item is about 330 bytes (`id`, `slug`, `status`, four dates, `data`; no `html` now), so ~330 KB per 1,000 and ~870 KB for 2,630 (today 2.5 MB). Public reads already carry a weak `ETag` (SHA-1 of the body, cache.ts) and `public, max-age=60`. femtocms does not compress responses itself (**Builder's call:** Cloudflare's edge compresses JSON for clients that accept it, and the Worker spends no CPU on that). The acceptance run records `Content-Encoding` and the bytes on the wire.
- **Worker CPU (Paid, 30 s):** a page of 1,000 full product rows is estimated at 10–20 ms, 2–5 ms with the projection; `html=1` over 1,000 bodies of 1 KB perhaps 100–250 ms (0.18.0: 100 of them at 12 ms median, 25 ms p90). All far inside Paid's limit.
- **Worker CPU (Free, 10 ms):** pages stay at 100, as in 0.18. A default list now renders no Markdown, so it costs less than 0.18's. A page with `html=1` costs what 0.18's did (12 ms median, 25 ms p90 for 100 bodies of 1 KB), which already went over 10 ms on some requests; 0.19.0 does not make that worse.
- **Rows read:** about `offset + limit + 1` per page (index walk). On Paid, 3 pages of 2,630 read ~5,600 rows instead of ~38,000 for 27 pages.

### Approaches considered

- **Caps by the site's Workers plan (chosen by the owner, 2026-12-17).** Simple to state, every page is full, and each plan gets what its CPU limit allows.
- **A page budget with `nextOffset` (the previous owner decision).** Replaced on 2026-12-17: an internal number nobody could promise, short pages that embeds had to fill with follow-up requests, and a more complex page statement, all to keep Free pages under 10 ms while Paid sites did not need it.
- **`fields` raises the cap to 1,000 (the earlier draft).** Replaced: it still let a 1,000-entry page with long fields go over the CPU limit, and it made a rule an AI had to learn.
- **A separate export endpoint (`/api/<c>/all`, streamed NDJSON).** Rejected: a second read API to document and cache, with the same CPU and result-size limits once it is used.
- **Keyset (cursor) paging.** Rejected for now (0.16.0 non-goal). It removes the `OFFSET` walk but not the request count, which is the problem.
- **Refusing `limit` above the maximum (`bad_request`).** Rejected: page embeds and scripts may already send a large `data-limit` or `limit`, and a page must not break. A script written against a Paid site (or local `dev`) keeps working on a Free one: it gets pages of 100 and follows `nextOffset`.

## Item 2: Markdown HTML only on request (`html=1`)

### Decision (owner)

- **Default:** a Markdown field comes only as its source in `data.<field>`. The entry has no `html` object. Nothing is rendered, so the request spends no CPU on it.
- **With `html=1`:** a Markdown field comes only as rendered HTML in `html.<field>`, and `data.<field>` is left out for those fields. Other fields are unchanged.
- **The same for the single-entry GET** (`GET /api/<collection>/<id-or-slug>`), with or without `preview`.
- **MCP tools never return HTML.** There is no option. `list_entries`, `get_entry` and every write tool return the Markdown source.
- **The page embed (`embed.js`) and `femtocms/render` always send `html=1`** (`requestSearch` in render/core.js adds it). The built-in list display (a list with no template) today prints a Markdown field named in `data-fields` as source text. It now uses the HTML.
- **Rendering on the server's own pages, feeds and PHP is unaffected.** They render in the Worker: `coreLoader` goes through `requestSearch`, so it carries `html=1`; feeds call the renderer themselves.
- **This is a breaking change** for API clients that read `html.<field>`, and for own Workers on an older `femtocms/render`. It goes in `### Action needed`.

### Details (Builder's calls unless marked)

- **`fields` decides which Markdown fields appear.** `fields=title&html=1` has no `html.body`. With `html=1` the `html` object is always there, `{}` when no Markdown field is shown.
- **Expanded entries follow the same parameter.** With `html=1`, their Markdown fields also come only in `html` (the embed renders expanded entries' HTML today). Without it, they come as source.
- **Markdown inside a `list` field stays source in both modes,** as today (it was never rendered).
- **Write answers carry no `html`.** `POST`, `PATCH`, `PUT`, publish, unpublish, review and restore answer with the source only. Reason: the writer is an AI or a script that reads its own source back, and rendering on every write costs CPU for nothing.
- **The CLI has no HTML option** either, like MCP. `entries get --json` shows the source.
- **The HTML is safe for `innerHTML`.** Raw HTML in Markdown is escaped, and URLs that hide a script scheme are dropped (0.18.0). Links and images that point at this site's media become absolute URLs of the files' current versions. The Markdown source keeps the links as written; an editor leaves them as they are.
- **Cost:** a default list skips `renderMarkdownFields` and the media lookup for links inside Markdown.
- **A browser that cached the old `embed.js`** (`max-age=300`) shows Markdown fields as source text for up to 5 minutes after the upgrade. Accepted: it heals itself, and the CHANGELOG need not mention it.
- **The preview page** (`/preview/:token`) and `describeEntry` (page descriptions) read `html` inside the Worker. They ask for it internally.

### Approaches considered

- **Both forms always (0.18).** Rejected: the CPU cost on every read (Why, item 4), and AIs reading HTML they may save back.
- **HTML by default, `html=0` to turn it off.** Rejected: the default would keep the cost, and the safe form for an AI would be the one it has to ask for.
- **`html=1` adds `html` and keeps `data.<field>`.** Rejected by the owner: one form per request keeps answers small and makes it impossible to save HTML into a Markdown field by accident.

## Item 3: on/off query parameters, and parameters a read does not know

### Decision (owner): one rule for every on/off query parameter

- `1` and `true` mean on. `0` and `false` mean off. Leaving the parameter out means off.
- Any other value is a `400 bad_request` naming the parameter and the accepted values. That includes an empty value (`?total=` or `?total`). For example: `Invalid force (received "yes")`, hint `force is on or off: use force=1 (or true) for on, force=0 (or false) for off.`
- The docs write `=1`. This is final, not a step toward 1.0.

**Every on/off query parameter in the HTTP API** (from routes.ts, query.ts and index.ts):

| Parameter | Where | Before 0.19.0 |
|---|---|---|
| `html` | `GET /api/<collection>`, `GET /api/<collection>/<id-or-slug>` | new |
| `total` | `GET /api/<collection>`, `GET /api/media` | already this rule |
| `force` | `DELETE /api/media/:id` | only `1` was on; anything else was off |
| `new` | `POST /api/media` | only `1` was on; anything else was off |

Other query parameters carry values, not on/off: `limit`, `offset`, `sort`, `filter[…]`, `fields`, `expand`, `status`, `preview`, `md5`, `size`, `filename`, `alt`, `user`, and `v` on `/media/…`. On/off values in JSON bodies (`force` in `POST /api/media/delete`, `apply` and `ignoreTrashed` in prune) are JSON booleans and do not change. **Builder's call:** one helper (`onOff(query, name)`) reads all four, so a new one cannot drift. MCP and the CLI pass typed booleans or `1`, so they need no change.

### Builder's call: reads refuse query parameters they do not know

- **Today** `parseListParams` ignores a name it does not know (`// unrelated query params are ignored`). So `?order=-publishedAt`, `?per_page=1000`, `?draft=1` or `?q=sale` answer a plausible but wrong list. The AI check ranked this among the most harmful mistakes (B1.1, B2.3).
- **In 0.19.0** `GET /api/<collection>`, `GET /api/<collection>/<id-or-slug>` and `GET /api/media` answer `400 bad_request` for a name they do not know: `Unknown query parameter "order"`, with a hint listing the names that read takes:
  - a list: `limit`, `offset`, `sort`, `filter[<field>]`, `fields`, `expand`, `status`, `total`, `html`;
  - one entry: `fields`, `expand`, `html`, `preview`;
  - the media list: `limit`, `offset`, `total`, `md5`, `size`.
- **Names that start with `_` are ignored,** so a cache buster (`_=1734300000`, as jQuery sends) keeps working.
- `embed.js` and `femtocms/render` send only names the API knows (`requestSearch`), so pages are unaffected.
- Other routes keep ignoring unknown names. They take one or two named values, and a wrong one there shows itself (for example a refused delete).
- This is a breaking change for scripts that send stray parameters. It goes in `### Action needed`. The owner chose to refuse them (see "Owner answers").

## Item 4: `POST /api/<collection>/batch`

### Request

```http
POST /api/products/batch
Content-Type: application/json

{ "items": [
  { "id": "e_0001abcd0001", "data": { "price": 1030 } },
  { "slug": "p-2001", "create": true, "data": { "title": "New product", "code": "P-2001", "price": 500 }, "status": "published" },
  { "slug": "p-0007", "data": { "price": 2060 }, "status": "published", "publishedAt": "2027-01-01T09:00:00+09:00" }
] }
```

- `items`: 1 to the site's batch max: 100 on Workers Free, 1,000 on Workers Paid (owner, Revision 2026-12-17). 0 items, or more than the max, is refused: `bad_request`, message `A batch takes 1 to <max> items (received <n>)`, hint `This site takes up to <max> items per batch. Send them in batches of <max>; the CLI's entries batch does this for you.` (`<max>` is the site's number). A list's `limit` is lowered, but a batch is refused, because dropping items would lose writes.
- Each item has:
  - `id` **or** `slug`, naming its entry.
    - With `id`, the entry with that id must exist (`not_found` otherwise). A `slug` in the item renames the entry, as `PATCH` does (`null` clears it).
    - **(owner) With `slug` and no `create`,** the live entry holding that slug now is updated. When no live entry holds it, the item is `not_found`, and so nothing in the batch is saved. The hint says: `No entry has the slug "p-2001". To create a new entry with it, add "create": true to the item.` When the slug is a former slug of an entry, the hint also names that entry's id (**Builder's call**).
    - **(owner) With `slug` and `"create": true`,** a slug no live entry holds creates a new entry with it, and a slug a live entry holds updates that entry (upsert). The answer's `result` (`created` or `updated`) shows which. Former slugs are not resolved, because writes never resolve them: a slug that is only a former slug creates a new entry, which then holds it.
    - **(owner) `create` on an `id` item is refused** (`bad_request`, `create cannot be used with id`, hint `To create an entry, name it by slug with "create": true.`). `create` must be `true` or `false`; `false` is the same as leaving it out (**Builder's call**).
  - `data`: the same meaning as the single write. For an existing entry it is **merged** like `PATCH` / `update_entry`: a shallow merge over the stored data (`{ ...stored, ...data }`). A field sent replaces that field whole, `json` and `list` fields too. `null` clears a field. Fields not sent are kept. For a new entry it is the data of `POST`, with defaults applied.
  - `status` (`"draft"` | `"published"`), optional, as in `PUT` on a single collection (the existing model). On a new entry it is the created status (default draft). On an existing entry, `"published"` on a draft publishes it, exactly as `publish_entry` does: required fields enforced, `publishedAt` = the item's, else the stored one, else now; a future time schedules it; an `unpublishAt` that has passed is refused; a review request is cleared. `"draft"` on a published entry unpublishes it, keeping its dates. The same status as now, or none, changes nothing about the status.
  - `publishedAt`, `unpublishAt`: as `POST` and `PATCH`, with the same window rules (`unpublishAt` later than `publishedAt`; a published entry cannot lose its publish time).
- **Controller's call: an item with both `data` and a status change is one save.** Examples are `{ id, data: { price }, status: "published" }` on a draft, or a data change with `"draft"` on a published entry. Single writes have no one call to copy here: they take two (PATCH, then publish or unpublish), which keep two revisions. A combined item works like this:
  - `data` is merged over the stored data as PATCH merges it.
  - The merged data is validated once, against the **resulting** status. Required fields are enforced when the result is published, as a publish would enforce them, and not when it is a draft.
  - The status change then applies its own rules: the publish time default, the window and the passed-`unpublishAt` checks, the cleared review flag, the kept dates on unpublish.
  - It writes one UPDATE and **one revision** (of the entry as it was).
  - Errors come in PATCH order (slug and dates, the patch's types and references, the merged data, unique values), then the publish checks.

  Reason: one item is one change, and a revision in between would hold a half-applied state that nobody saved on purpose. Two saves would also double the rows written.
- **Builder's call: an item with neither `id` nor `slug` is refused.** Every item then names its entry, so the same batch sent twice never creates anything twice. That makes resending safe after a lost answer, `create` items included: the second time, the slug is held, so the item updates (and comes back `unchanged`).
- **Builder's call: unknown item properties are refused** (`items[3].stauts`). The single routes ignore unknown keys, but a misspelt key in a bulk write would silently do nothing on hundreds of entries.
- **Builder's call: the body is capped at 10 MB on every plan** (`payload_too_large`, checked on `Content-Length` before it is read, and again on the text). The Worker holds the text, the parsed items, the merged data and the bound values at once, and D1 documents no batch payload size. 100 entries of 100 KB fit, and so do 1,000 of 10 KB. The CLI's `entries batch` also keeps each request under the cap (see "CLI").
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
- `warnings`: an array of strings, always present (`[]` when none). They are the texts single writes give (draft references, `draftRefWarnings`), prefixed with `items[<i>] (<slug or id>): `. **Builder's call:** a top-level `warnings` array is what the CLI already prints to stderr (`Warning: …`, cli/src/output.ts). They are computed against the state *after* the batch, so a reference to an entry that the same batch publishes does not warn.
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

- `items` holds, per failing item, exactly the error a single write would give (code, message, issues, hint), so an AI reads it as it reads single errors. `issues` is the same problems flattened with `items[<i>].` in front of each path, for clients that read only `issues`. The HTTP status is 422 whatever the item codes are, `not_found` items included: every `validation_failed` in femtocms is 422 (the plan's ledger ruling 1, confirmed by the owner on 2026-12-17). **Builder's call:** one fixed status and code for "items failed"; the per-item codes are inside.
- Errors about the batch itself come back as they do now, before any item is looked at: no key or a reader key (`forbidden`, as `assertStaff`), unknown collection, `single` collection, bad body, item count (against the site's batch max), size.
- Item checks, in the order a single write makes them (so the same input gives the same message): permission, then target (`not_found`, including a slug without `create`), slug and dates, data, references, unique values. In addition:
  - the same entry named twice (by id, by slug, or by both): every such item gets `bad_request` `The batch names this entry more than once (items[2], items[7])`, hint `Put the changes into one item.`;
  - the same slug, or the same value of a `unique` field, in two items: both get the unique issue, `already used by another item of this batch (items[4])`;
  - a slug or unique value that another entry holds now is refused, even if the same batch moves it away from that entry. **Builder's call:** the write applies items in order, so a swap would fail inside the D1 batch. The hint says to do it in two batches, through a temporary value. Swaps are rare in bulk edits;
  - a slug held by an entry in the trash gets the existing `conflict` text and hint ("That slug is used by an entry in the trash…"), with or without `create`.

### Permissions (owner: identical to single writes)

`assertStaff` for the batch; then, per item, the rule of the single write it stands for. Creating a draft needs a contributor, creating it published an editor (`assertCanCreate`). An update needs `assertCanEdit` on the entry as it is now (a contributor only for their own drafts). A status change needs `assertCanPublish`. A `create` item that finds an existing entry is an edit of that entry. One forbidden item refuses the whole batch, so no partial "what I was allowed to do" happens.

### Write path

Three sequential D1 round trips, like a single write since 0.15:

1. **One read batch:** the caller's key (`callerCtx`), the collection, and the target rows (by id: `id IN json_each(?)`; by slug: `slug IN json_each(?)`, the trash included, so the item can be told why; and the former slugs of the slugs not found, for the hint), each served by an index. The body has been parsed before this, after the size check.
2. **One check batch:** the lookups for every item's references and media (`lookupStatements`, JSON arrays, one statement each), and **one unique statement per unique field** for all items' values at once (`json_extract(e.data, '$.<f>') IN (SELECT value FROM json_each(?))`, which must plan onto `entries_unique_<f>`, pinned with `EXPLAIN QUERY PLAN`). Not one statement per item.
3. **One write batch,** in item order: per update, the revision INSERT (when the content changes) and the guarded UPDATE, the same SQL as `saveRow`; per create, the guarded INSERT; per slug change, `formerSlugStatements`; then **one** prune statement for all updated ids (`pruneStatement` already takes a list). No saved-row SELECTs: the answer is built from what was written.

**Builder's call: share the code.** Single writes and the batch go through one per-item planner (target and role checks, parse, validate, merge, `persistable`, windows, refs, unique values, the `Change`) and one statement builder. The single routes keep their behaviour, including their own answers, and parity tests run the same inputs through both. Two copies of the write rules would drift.

**Guards must abort the whole batch.** A guarded statement that matches no row does not fail, and D1 rolls a batch back only when a statement fails. So each guarded write must *fail* when its guard does not hold. For example, write `CASE WHEN <guard> THEN ? ELSE NULL END` into the NOT NULL `data` column, or add an asserting statement after each write that fails when `changes() = 0` (`SELECT json(CASE WHEN changes() = 0 THEN 'x' ELSE '0' END)`). The mechanism is the builder's. It must be proven on miniflare and on real D1 (acceptance step 6) that a guard failing at item 99 leaves items 0–98 unwritten. When the batch fails this way, the Worker reads the target rows once more to name the changed items, and answers `409 conflict`: `An entry changed while the batch was being saved, so nothing was saved`, hint `Read the entries again and send the batch again.`, with `items` when it can tell which. A slug or unique value taken by another write in between (a `create` item's slug included) gives the same kind of 409 through the UNIQUE constraint or the unique guard.

**Statements per batch:** at most ~3 per updated item, plus one prune statement and up to 2 per slug change. That is ~300–500 statements for 100 items and ~3,000–5,000 for 1,000 (Paid), each under 2 KB of SQL and ~25 bound values, sent as one D1 query. The round trip 1 and 2 statements take their id, slug and value lists as JSON arrays, so they do not grow in number with the item count.

**Cost estimates (acceptance measures them):**
- Rows written: ~8 per changed entry (0.16 acceptance: entry, index rows, revision), so ~800 per 100-item batch, ~8,000 per 1,000-item batch, and ~21,000 for all 2,630 products: a fifth of a Workers Free day. Unchanged items write nothing.
- Rows read: ~targets + unique index probes + lookups + the revisions being pruned (~25 per entry), ~3,000–4,000 per 100 items, ~30,000–40,000 per 1,000.
- CPU: ~3–8 ms for 100 products of 2.2 KB (JSON parse of the body, two validations and a content comparison per update, statement building), so ~30–80 ms for 1,000 on Paid. No Markdown is rendered: the answer carries no entries.
- Wall time: 3 round trips plus a heavier write batch, ~0.3–1 s for 100 against ~100 × 0.4 s for single writes; a 1,000-item write batch must stay well inside D1's 30 s per call (acceptance measures it).

**Scheduled and expiring entries:** an item may schedule (`status: "published"` with a future `publishedAt`) or set `unpublishAt`. The rules and errors are the single write's. The rebuild webhook needs nothing new: every write moves `entries.updated_at`, which the change signature reads (webhook.ts), so a batch is one change and sends at most one webhook.

**References:** checked per item against one lookup, as in single writes. An item cannot reference an entry the same batch creates, because its id is not known yet. The docs say to send such entries in an earlier batch.

### Busy database (0.15 semantics)

- A transient D1 error in round trip 1 or 2 is `503 unavailable` with `retrySafe: true` (nothing was sent that writes, `guardedDb`). In the write batch it is `retrySafe: false`, as for every write. The batch adds to the hint: `The batch may have been saved. Sending the same batch again is safe: each item names its entry by id or slug, and items already saved come back unchanged.`
- **Builder's call:** the CLI's `entries batch` resends a 503 up to 3 times even when `retrySafe` is false, because a resent batch cannot create twice or change twice. Other writes keep 0.15's rule.
- `limit_exceeded` (429) is never retried, as before.

### MCP: `save_entries`

- Input `{ collection, items }` with the item schema above (`create` included). `status` is in the schema only for roles that may publish, as with `create_entry`.
- `annotations: { destructiveHint: true }`. **Builder's call:** one call changes up to 1,000 entries, published ones included, and has no single undo: revisions are per entry. A client confirmation costs little.
- The MCP server is built per request, so its texts carry the site's own numbers: `<batch max>` and `<list max>` below stand for the site's batch max and list max (100 or 1,000), written as numbers.
- Description: "Create or update up to <batch max> entries of a list collection in one call (this site's maximum). Each item names its entry by id, or by slug. A slug that no entry holds is an error, unless the item has \"create\": true: then it creates a new entry with that slug (and updates the entry if the slug is taken). data is merged into the entry's data like update_entry: a field you send replaces that field whole, fields you leave out stay, null clears a field. Send only the fields you change, never values you got through expand. A new entry is a draft unless status is \"published\"; status \"draft\" unpublishes. All or nothing: if any item is invalid or not allowed, nothing is saved and error.items lists each problem. Do not change values the person gave you to make a batch pass: tell them which item and field failed. Sending the same batch again is safe. For changes to many entries: read them all first with list_entries (follow nextOffset until hasMore is false), compute the new values once, then save in batches of <batch max>. Each call is all or nothing; a series of calls is not."
- Instructions: the approval rule stays. Publishing many entries with `status` needs the owner's approval as `publish_entry` does.
- Answer: the HTTP answer.

### CLI: `entries batch <collection> --file <items.json>`

- **Builder's call: the file is a JSON array of items** (`-` reads stdin). It has the same shape as `items` in the HTTP body, and `entries list --json | jq '[.items[] | {id, data: {price: (.data.price * 1.03 | round)}}]'` produces it. JSONL would be a second format.
- **(owner) The CLI sizes its batches from the site.** Before sending, it reads `GET /api/me` once and takes `limits.batch` (the site's batch max; 100 when the answer has none, which is what an older Worker gives). **Builder's call:** a batch is also closed early when adding the next item would take its JSON body over 10 MB (the body cap), so 1,000 large items go as several smaller batches instead of a `payload_too_large`. A single item over the cap is sent alone and its error reported.
- **(owner) A file of more items than one batch holds is sent in batches, one after another, and stops at the first batch that fails.** A line per batch (`Saved items 1–100 (batch 1 of 27): 0 created, 98 updated, 2 unchanged`) and a total. When a batch fails, the CLI prints the failing items numbered by their place in the file, with id or slug and message. It then prints `Saved: items 1–<n> (batches 1–<k> of <m>). Not saved: items <n+1>–<total>. Fix the file and run the same command again: items already saved come back unchanged.` and exits 1. With `--json`, the error carries `saved: { items: n, batches: k }`. Each batch is all or nothing; the file as a whole is not, and the docs say so. Batches go one at a time, not in parallel, to keep D1 from overload (the 0.15 report).
- `--json` prints `{ items, warnings }` for the whole file; warnings also go to stderr, as now.

### Approaches considered

- **One request, all or nothing (chosen by the owner).** An AI can fix and resend without working out what was saved, the reasoning of 0.15's `media delete`. It needs guards that abort the batch.
- **A slug that no entry holds always creates (the earlier draft).** Replaced by the owner: a misspelt slug would create a stray entry (AI check B2.5).
- **One request, per-item success.** Rejected: the answer becomes a partial state the AI must reconcile, and the request holds the same work.
- **Parallel single writes (or JSON-RPC batches on `/mcp`).** Rejected: still one HTTP request (or tool call) and 3 round trips per entry, and parallel writers overloaded D1 in 0.15.
- **A server-side bulk expression ("price × 1.03 where category = x").** Rejected: a query language to design and explain, and an AI computes the new values better. It is not what "add only what an AI cannot reproduce" leaves room for.
- **Separate code for the batch.** Rejected (see "share the code").

## Item 5: "action needed" notes at the end of `upgrade`

### Decision (owner)

At the end of `upgrade`, the CLI prints the CHANGELOG's `### Action needed` bullets of every version after the one production ran and up to the one it just deployed. 0.18.0's section and 0.19.0's own are the first real content.

### Format: `cli/assets/upgrade-notes.json`

The package does not ship CHANGELOG.md, so the notes go in a small JSON file the package ships:

```json
{
  "format": 1,
  "from": "0.18.0",
  "notes": [
    { "version": "0.18.0", "render": false, "php": false,
      "text": "Bare URLs and e-mail addresses in Markdown are no longer links. Ask your AI to find them in your entries and write them as `<https://…>` or `[text](https://…)`." },
    { "version": "0.18.0", "render": true, "php": false,
      "text": "If your own Worker renders pages with `femtocms/render`, upgrade it too, so page descriptions keep spaces at line breaks." }
  ]
}
```

- One note per bullet, in CHANGELOG order. The text is the bullet, word for word. Prose after the bullets (0.18.0's "0.18.0 does not search entries for these itself…") is not a note.
- `render: true` means sites that use `femtocms/render` must upgrade it to this version or later.
- `php: true` (**Controller's call**) means sites served by `femtocms php` must generate their files again with this version and upload them. PHP hosting has the same "your copy is outside the Worker" problem as `femtocms/render`: `femtocms.php` and `.htaccess` live on the PHP host, and `upgrade` cannot reach them. No note sets it yet.
- **Builder's call: a JSON file in `cli/assets/`,** which the package already ships, imported by the CLI so it is also bundled. Other tools, and an AI reading `node_modules/femtocms`, can use it without running anything. The builder may generate it from CHANGELOG.md in the build instead of keeping it by hand. Either way the CHANGELOG is the source and the test below holds.
- **`from` is 0.18.0** (owner: the first release with an `### Action needed` section). Older releases are not backfilled (owner, see "Owner answers"). A production older than 0.18.0 gets one extra line: `Releases before 0.18.0 list what to change only in the CHANGELOG: https://github.com/yjmtmtk/femtocms/blob/main/CHANGELOG.md` (**Builder's call**).
- **The earlier audit, kept for a later backfill.** The previous draft audited every release from 0.6.0 for actions an existing site must take (including two security fixes in "Fixed"). If the owner wants them, each becomes an `### Action needed` section in its release and `from` becomes 0.6.0; nothing else changes:

  | Version | Note (gist) | render | php |
  |---|---|---|---|
  | 0.8.0 | `webhook` became a reserved collection name; move a collection named `webhook` to another name. | | |
  | 0.10.0 | `render` became a reserved collection name; move a collection named `render` to another name. | | |
  | 0.11.0 | `femtocms/render`: a list request's `filter` is `[parameter, value]` pairs and the request has `empty`. | yes | |
  | 0.12.0 | Regenerate `femtocms.php` (`femtocms php --out <dir>`) so former-slug `301`s reach visitors. | | yes |
  | 0.12.3 | Security: `.htaccess` for PHP hosting must deny `.femtocms`; run `femtocms php --out <dir>` again and merge the new line; never upload `.femtocms/`. | | yes |
  | 0.14.0 | Image fields take images only: change the fields `upgrade` lists to `file`. | | |
  | 0.15.0 | `media delete` refuses media that entries use: pass `--force` (`?force=1`). MCP `delete_media` answers `{ trashed: [id] }`. | | |
  | 0.16.0 | Upgrade `femtocms/render` with the Worker (it waits for `total`); scripts that read `total` ask with `?total=1`. | yes | |
  | 0.17.0 | Use the 0.17 CLI with a 0.17 site; drop `--confirm` from `trash empty`. | | |
  | 0.17.1 | Security: if you moved a local site into production by hand, revoke the local owner key there. | | |

### CHANGELOG stays the source

- A release that needs action has a `### Action needed` section first under its heading. Its bullets are the notes' texts, word for word; details stay in "Changed".
- **Test `upgrade notes match the CHANGELOG`** (cli/test/upgrade-notes.test.ts) parses CHANGELOG.md. For every version from `from` on, the `### Action needed` bullets equal the notes of that version, in order, and every note's version has a heading. A note is `render: true` exactly when its text names `` `femtocms/render` ``, and `php: true` exactly when it names `femtocms php`. The versions are valid `x.y.z` and sorted. The test fails the gate (`npm test`) when either side is edited alone.
- **Approaches considered:**
  - Parse CHANGELOG.md at run time and ship it in the package. Rejected: parsing prose at run time, for a file the package does not ship.
  - The Worker reports what changed. Rejected: an old Worker cannot know what a later release breaks.
  - Fetch the notes from GitHub or npm during `upgrade`. Rejected: a network dependency, and the notes belong to the package being installed.

### Where the old version comes from

- At the start of `upgrade`, before any migration, the CLI reads `GET <profile url>/api` (no key needed) and takes `version`. This is the version of the Worker that production runs, which is the one that matters for both the API and `femtocms/render`.
- Notes are those with `from < version ≤ to`, where `to` is the package version, compared as `x.y.z` numbers.
- **Builder's call: when the version cannot be read** (no answer, no `version`, not `x.y.z`), the CLI prints every note, under `Could not read the version production ran before this upgrade; these notes cover every release from 0.18.0:`. Reading a note too many costs less than missing one.
- `from ≥ to` (running `upgrade` again, or an older package) prints nothing.
- **Builder's call: `deploy` prints the notes too** when it updates an existing production, because a second `deploy` replaces the Worker just as `upgrade` does. **Controller's call:** `deploy` prints them **only when production answered `GET /api` with a version** before migrating. When it does not answer (a first deploy, or a saved profile whose production was destroyed), `deploy` prints nothing. `upgrade` keeps printing every note when the version cannot be read, because there production always exists.
- Advice only: nothing in reading or printing the notes can fail the command (the rule of `reportImageFieldIssues`).

### What is printed

After `Updated: <url>`:

```
Action needed (production ran 0.17.1, now 0.19.0):
  0.18.0  Bare URLs and e-mail addresses in Markdown are no longer links. …
  0.18.0  If your own Worker renders pages with `femtocms/render`, upgrade it too, … [femtocms/render]
  …
  0.19.0  Markdown fields no longer come as HTML unless asked. …
  0.19.0  If your own Worker renders pages with `femtocms/render`, upgrade it together with the Worker. … [femtocms/render]
A site that uses femtocms/render (your own Worker or Astro project) must be upgraded too: npm install femtocms@0.19.0 there, then deploy it.
```

The render line is printed only when a printed note has `render: true`. When a printed note has `php: true`, a closing line of its own follows: `A site served by femtocms php (PHP hosting) must be generated again: run femtocms php --out <dir> with this version, merge .htaccess.femtocms into your .htaccess, and upload femtocms.php and .htaccess.` The "before 0.18.0" line comes last when production was older. With no notes and no such line, nothing is printed. **Builder's call:** the CLI does not look into the current folder's `package.json`, because a site's own Worker usually lives in another repository.

`--json`: `upgrade` already prints `{ url }`. It becomes `{ url, plan, from, to, actionNeeded }` (`plan`: item 6; `from`: the version read, or null; `actionNeeded`: the notes printed, as `{ version, text, render, php }`, `[]` when none). The text lines go to stderr, as every `upgrade` log line does with `--json`.

## Item 6: the site knows its Workers plan (owner, Revision 2026-12-17)

### Where the plan comes from

- **`deploy` and `upgrade` detect the plan** of the Cloudflare account the site runs on, before deploying the Worker: `cf accounts subscriptions get` for that account (`--per-page 50`). The account is on Workers Paid **only** when some subscription has `rate_plan.id` `"workers_paid"` **and** `rate_plan.scope` `"account"` **and** `state` `"Paid"` (verified by the controller on a real account, 2026-12-17). `state` alone decides nothing: free plans such as `"teams_free"` also show `state: "Paid"`. A zone-scoped `"free"` subscription is a domain's plan, not Workers, and is ignored. Every other answer is Free. The Worker cannot detect its plan itself.
- **When detection fails** (cf errors, the login lacks permission, the answer cannot be read), the site is Free (owner), and the CLI prints a hint that `--plan paid` sets it.
- **`--plan free|paid`** on `deploy` and `upgrade` overrides detection, and then no detection runs. Another value is refused before anything changes. The order is: `--plan`, then detected, then Free.
- **`upgrade` detects again every time,** so a site whose account went down to Free gets Free caps at the next `upgrade` or `deploy`. Between those runs it keeps the caps it was deployed with (see "Open points for the owner"). A `--plan` is not remembered: the next `upgrade` detects again.
- The CLI prints one line before `Deploying the Worker` / `Updating the Worker`: `Workers plan: Paid (detected): lists up to 1,000, batches up to 1,000`, with `(--plan)` in place of `(detected)` when the flag was given. For Free it reads `lists up to 100, batches up to 100`. When detection failed, the line reads `Workers plan: Free (could not detect it: <reason>): lists up to 100, batches up to 100. If this account is on Workers Paid, run the command again with --plan paid.`

### Where it is stored

- **A Worker setting:** a text binding `PLAN` (`"free"` or `"paid"`) in the Build Output's `worker.config.json`, next to `SITE_NAME`. It costs nothing per request (no D1 read), and a new Worker always carries the plan it was deployed with.
- **Missing setting = Free.** Only the exact value `"paid"` gives Paid caps, so a Worker deployed by an older CLI, or a hand-edited value, is Free.
- **Only the CLI writes it (owner).** The HTTP API and MCP can read the plan and the caps (`GET /api/me`) but cannot change them: the Worker cannot verify a plan, and a wrong `"paid"` on a Free site makes large requests die at the CPU limit.
- **The profile** saves it too (`site.plan`), only so that commands which write the Build Output again without detecting (`webhook`'s schedule change) carry the same value. `deploy` and `upgrade` never read it.
  - *Superseded by the controller ruling 2026-12-17:* `deploy` and `upgrade` do read it, as the fallback when detection fails (order: `--plan`, detected, stored, Free), and a `--plan` is stored; see docs/reference.md "Workers plan".

### Local `dev`

**Builder's call: local `dev` uses the Paid caps** (lists up to 1,000, batches up to 1,000). Reasons: miniflare enforces no CPU limit, and big imports and bulk edits mostly happen during development. `dev --plan free` runs the local site with the Free caps, for trying a script against what a Free production will allow. The docs say it plainly: "Local `dev` uses the Workers Paid caps. A script that works locally with 1,000 still works on a Free site: lists are lowered to 100 (follow `nextOffset`), and `entries batch` sends batches of the site's size; a direct `POST /api/<collection>/batch` of more than 100 items is refused there."

### How callers learn the caps

- **`GET /api/me`** (any key, any role) answers `{ user, plan, limits: { list, batch } }`: `plan` is `"free"` or `"paid"`, `limits.list` the list max, `limits.batch` the batch max. **Builder's call:** not in the public `GET /api`. A public reader learns its page size from `limit` in each answer and cannot write batches, and the account's billing plan is not shown to anonymous visitors.
- **MCP:** the `list_entries` and `save_entries` descriptions and the instructions carry the site's numbers (item 4, "MCP"; "Docs and tool wording").
- **Errors:** the batch-count error names the site's max (item 4).
- **CLI:** `entries batch` reads `/api/me` (item 4, "CLI"); `upgrade` and `deploy` print the plan line.
- **The reference** stays simple: "100 on Workers Free, 1,000 on Workers Paid", and "`GET /api/me` shows which".

## Docs and tool wording (what an AI reads)

These texts replace the appendix's rules.md. They go into docs/reference.md, the MCP tool descriptions and instructions, and the CLI help. Each place repeats the rules it needs, because an AI often reads only one place.

### Reading a list (docs/reference.md, HTTP API)

- List parameters: "`limit` (entries per page, default 10, up to 100 on Workers Free and 1,000 on Workers Paid; a larger number is lowered to the site's maximum, and `GET /api/me` shows which plan the site is on; local `dev` uses the Paid maximum), `offset` (default 0), `sort` (for example `sort=-publishedAt,title`; `-` means descending), `filter[field]=value` or `filter[field][gte]=1000` (operators `eq ne lt lte gt gte contains in`), `fields`, `expand`, `status` (`draft`, `published`, `pending`, `all`; staff keys only; default `published`), `total=1`, `html=1`. Any other name is refused with `400`; names that start with `_` are ignored (for cache busting)."
- "The default order is newest `publishedAt` first (drafts, which have none, last), then newest created, then `id`. Every order ends with `id`, so pages never overlap."
- "The answer is `{ items, limit, offset, hasMore }`, plus `nextOffset` when `hasMore` is true, and `total` with `total=1`. `limit` is the limit used."
- "Every page holds `limit` entries, except the last. `hasMore: false` means the list has ended. While `hasMore` is true, ask again with `offset` set to `nextOffset`."
- "`fields` names the data fields you want. `id`, `slug`, `status` and the dates always come with the entry, whatever `fields` is. Fewer fields make a page smaller and faster."
- "Every list shows only published entries, unless a staff key passes `status` (`status=draft`, or `status=all` for both)."
- "On/off parameters (`total`, `html`, `force`, `new`) take `1` or `true` for on and `0` or `false` for off. Any other value is refused with `400`."
- "Reading a whole collection": the loop below, and "Ask only the fields you need. The loop asks for 1,000 and follows `nextOffset`, so it works on both plans: a Free site answers pages of 100. Each page reads `offset + limit + 1` rows (D1 counts them). Very large entries (tens of KB each) make a page of 1,000 large: use a smaller `limit` or `fields` for them."

  ```js
  async function loadAll(base, collection, fields) {
    const items = [];
    for (let offset = 0; ; ) {
      const page = await (await fetch(`${base}/api/${collection}?fields=${fields}&limit=1000&offset=${offset}`)).json();
      items.push(...page.items);
      if (!page.hasMore) return items;
      offset = page.nextOffset;
    }
  }
  ```

- "**When your writes change what a list matches, read first, then write.** Publishing drafts changes what `status=draft` matches, and changing prices changes a `sort=price` order. Paging with `offset` while you write skips entries. Collect all the ids first, then write."
- "Public collections need no key. Never put a key in browser code: anyone can read it."

### Markdown fields (docs/reference.md, near the browser example)

- "By default a Markdown field comes as its Markdown source in `data.<field>`. This is what you read, edit and save back. There is no `html`."
- "With `html=1`, a Markdown field comes only as HTML in `html.<field>`, and `data.<field>` is left out. Use it only to show content. Never save HTML into a Markdown field. The same holds for `GET /api/<collection>/<id-or-slug>`."
- "The HTML is safe to insert with `innerHTML`: raw HTML in the Markdown is escaped, and script URLs are dropped. Links to this site's media are absolute URLs of the current file versions. In the source, leave such links as they are."
- "The page embed (`embed.js`) and `femtocms/render` ask for HTML themselves. Templates need no change."
- The browser example becomes "the latest 20 news, with their bodies", and shows the HTML rule (`item.html.body`). One request is enough: 20 is within every plan's maximum.

  ```js
  async function latest(base) {
    const page = await (await fetch(`${base}/api/news?html=1&sort=-publishedAt&limit=20`)).json();
    return page.items; // item.data.title is text (use textContent); item.html.body is HTML
  }
  ```

### Writing (docs/reference.md, "Entries, drafts and publishing"; a new "Saving many entries at once")

- "A field you send replaces that field whole: a whole text, a whole list, a whole JSON value. Send only the fields you change. Never send back values you got through `expand`, or HTML you got with `html=1`."
- "`null` clears a field. A required field cannot be cleared on a published entry (or one the same write publishes). A unique field can be cleared."
- "A new entry is a draft unless you give `status: \"published\"`. Publishing checks the required fields."
- "Contributors save drafts. Editors, managers and admins also publish and edit published entries."
- "`POST /api/<collection>/batch` takes `{ items }`: up to 100 items on Workers Free, 1,000 on Workers Paid (`GET /api/me` shows the site's `limits.batch`; local `dev` takes 1,000), and at most 10 MB. More is refused: send them in batches of the site's size (the CLI does this). Each request is all or nothing. A series of requests is not."
- "Each item names its entry by `id`, or by `slug`. A slug no entry holds is an error, unless the item has `\"create\": true`. With it, the item creates a new entry with that slug, or updates the entry that holds it. `result` (`created`, `updated` or `unchanged`) says which. To change an entry you know, use its `id`."
- "If any item fails, nothing is saved: the answer (`422 validation_failed`) lists each failing item in `error.items` and each problem in `error.issues` (`items[3].data.price`). Fix those items and send the whole batch again. Do not change values a person gave you to make a batch pass: tell them which item and field failed."
- "`warnings` is an array of texts, each starting with `items[<i>] (<slug or id>):`. A warning does not stop the save."
- "A request that timed out, or failed with `503` and `retrySafe: false`, may have been saved. Compute new values once, before you write, and keep them. Then send the same batch again, which is safe: items already saved come back `unchanged`. Never send values computed from a new read after a partial run (a price raised by 3 % would be raised twice)."
- "An item cannot reference an entry the same batch creates: create it in an earlier batch."
- "Each saved entry writes about 8 rows (Workers Free allows 100,000 a day). Unchanged items write nothing."

### MCP

- `list_entries` description: "List entries of a collection, one page at a time: { items, limit, offset, hasMore, nextOffset } (total: true adds total). Each page holds limit entries, except the last; hasMore false means the end. While hasMore is true, call again with offset = nextOffset. By default only published entries; status \"all\" or \"draft\" shows drafts. Default order: newest published first (drafts last), then newest created. Markdown fields come as their Markdown source in data. id, slug, status and the dates always come, whatever fields is. Items are never cut short. If you will change entries this list matches, collect every id first, then write."
- `list_entries` `limit`: "Entries per page, 1-<list max> on this site. Default 10. A larger number is lowered to <list max>. Name only the fields you need: a page of <list max> can be hundreds of KB of text." (On a Free site: "1-100 … lowered to 100 … a page of 100 can be …".)
- `get_entry`: the result list loses `html`.
- `update_entry`: add "A field you send replaces that field whole. Never send values you got through expand."
- `save_entries`: the description under item 4.
- Instructions, one line for bulk changes: "For a change to many entries: read them all with list_entries (fields, limit up to <list max>, follow nextOffset until hasMore is false), compute the new values, then save them with save_entries in batches of <batch max> (this site's maximum)."

### CLI

- `entries list --limit`: "Entries per page (default 10; up to 100 on Workers Free, 1,000 on Workers Paid; a larger number is lowered)". The human output ends with `More: --offset <nextOffset>` when `hasMore` is true (**Builder's call**).
- `entries batch`: as in item 4, with "sent in batches of the site's size (100 on Workers Free, 1,000 on Workers Paid); each batch is all or nothing; the file as a whole is not".
- `deploy` and `upgrade` `--plan <free|paid>`: "The Cloudflare Workers plan of the account (default: detected; it sets the site's list and batch maximums)". `dev --plan <free|paid>`: "Caps of which Workers plan the local site uses (default: paid)".

## AI-misreading check: how each point is handled

The points are the appendix's B1 (ambiguities), B2 (likely mistakes) and B3 (surprises). "Wording" means the texts in the section above.

| Point | Handling |
|---|---|
| B1.1 filter and sort syntax missing; unknown params ignored | Wording gives `sort=-publishedAt`, the filter forms and the default order. Unknown parameters are refused (item 3). |
| B1.2 list lowers, batch "1–100"; `limit=0` | Wording says both: a list lowers, a batch refuses, with the reason (item 4). Both maxima are the site's (100 Free, 1,000 Paid), reported by `GET /api/me` and named in MCP texts and the batch-count hint. A limit below 1 is raised to 1, as today: not worth a change. |
| B1.3 `nextOffset` optional; empty page could loop | Owner: always present when `hasMore` is true, = `offset + items.length`; every page but the last is full. |
| B1.4 do `id`, `slug`, `status`, dates come with `fields`; `html` with `fields` | Wording: they always come. `fields` decides which Markdown fields appear in `html` (item 2). |
| B1.5 default sort and stability; paging while writing | Wording: the default order, "every order ends with `id`", and "read first, then write". |
| B1.6 slug typo creates; `id` and `slug` together; unknown `id` | Owner: creation only with `"create": true`. Wording: with `id`, a `slug` renames; an unknown `id` is `not_found`. |
| B1.7 merge depth | Wording: shallow; a field sent replaces that field whole. |
| B1.8 default status on create; stricter checks on publish | Wording: a new entry is a draft unless `status` is given; publishing checks required fields. |
| B1.9 CLI chunks not atomic; what happens at chunk 7 | Owner: the CLI stops at the first failing batch and reports what was saved. Wording: each request is all or nothing, a series is not. |
| B1.10 single writes and roles not described | Wording: one line on who may publish. The single-write routes are already in the reference. |
| B1.11 drafts in keyed lists | Wording: lists show published entries unless `status` is given. |
| B1.12 media links absolute or relative; keep source links | Wording: absolute URLs of current versions; leave source links as they are. |
| B1.13 how to use the embed | Not changed: the reference already documents `embed.js`, and the Markdown wording names it. |
| B1.14 MCP parameters not described | The MCP wording above. The tools' schemas carry every parameter. |
| B1.15 what "characters" means | Not changed: it is about the task, not femtocms. |
| B1.16 `expand` written back | Wording: never send `expand`ed values back. |
| B1.17 retries and timeouts | Wording: the timeout rule. The reference already describes `503` and `429`. |
| B1.18 is `html` safe for `innerHTML` | Wording: yes, and why. |
| B2.1 stopping at a short page | Pages are never short except the last. Wording repeats "`hasMore: false` means the end" in the HTTP and MCP texts; a `limit` lowered to the site's max shows in the answer's `limit`. |
| B2.2 paging while changing the matched set | Wording: "read first, then write" in the reference, `list_entries` and `save_entries`. |
| B2.3 guessed parameter names silently ignored | Unknown parameters are refused (item 3); wording gives examples. |
| B2.4 resending "current × 1.03" after a timeout | Wording: compute once, resend the same batch, never recompute after a partial run. |
| B2.5 misspelt slug creates; existing slug overwritten | Owner: `"create": true` required. Wording: use `id` for entries you know. |
| B2.6 a fragment or the whole entry sent back | Wording: a field replaces whole; send only fields you change; never `expand` or `html` values. With `html=1`, `data.<field>` is absent, so HTML cannot be read as source. |
| B2.7 "fixing" a failing value by itself | Wording in the docs and `save_entries`: tell the person which item and field failed. |
| B2.8 creating without `status` | Wording: a new entry is a draft unless `status` is given. |
| B2.9 key in browser code | Wording: public collections need no key; never put a key in browser code. |
| B2.10 `data.body` with `html=1` | The browser example uses `item.html.body`. |
| B2.11 expecting N items with `html=1` | A page holds `limit` items (up to the site's max), with or without `html=1`; the browser example asks for 20 in one request. |
| B2.12 more than the max in one request; a chunked run seen as atomic | Wording, the batch-count error's hint (with the site's max) and the CLI's report. |
| B2.13 LLM miscounts text length; list output truncated | Wording: list items are never cut short. A length filter or `bodyLength` is not added (non-goal): it is a new query feature, and an AI with a code tool can count. |
| B2.14 float rounding of `price × 1.03` | Not changed: it is the caller's arithmetic. |
| B3.1 two policies for out-of-range numbers | Kept on purpose; wording gives the reason (B1.2). |
| B3.2 `nextOffset` optional yet read unconditionally | Owner rule (B1.3); the docs loop reads it only while `hasMore` is true. |
| B3.3 how short a page can be | Only the last page is short (owner, Revision 2026-12-17). |
| B3.4 upgrade notes in the middle of the read/write rules | They stay in the reference's "Upgrade" section, not in these rules. The CHANGELOG says which version brings `html=1`, `nextOffset` and the batch. |
| B3.5 are the HTTP, MCP and CLI texts the same | No: the wording section gives each its own text, with the shared rules repeated. |
| B3.6 shape of `warnings` | Wording: an array of texts with the `items[<i>] (<slug or id>):` prefix. |
| B3.7 `null` on a required or unique field | Wording: a required field cannot be cleared on a published entry; a unique field can. |

## Tests (names and key assertions)

Worker (`worker/test/`):

- plan.test.ts (new):
  - `the plan comes from the PLAN setting`: `"paid"` gives Paid caps (list 1,000, batch 1,000); a missing setting, `""`, `"free"`, `"Paid"` and `"pro"` give Free caps (100, 100).
  - `GET /api/me reports the plan and the caps`: with any role's key, `{ user, plan, limits: { list, batch } }` on a Free and on a Paid env; the public `GET /api` has no `plan`.
- query.test.ts:
  - `limit up to the plan's list max`: `buildListQuery` with `limit: 1000` and the Paid max gives `LIMIT 1001` and `limit: 1000`; with the Free max it gives `LIMIT 101` and `limit: 100`; with and without `fields`, `expand` or `html`; `limit: 5000` gives the max; `limit: 0` gives 1.
  - `the page statement is 0.18's`: `EXPLAIN QUERY PLAN` equals 0.18's for the default order, `sort=-publishedAt`, a draft list and a filtered list, with and without a projection.
- list.test.ts (or in an existing list suite):
  - `every page but the last is full`: 2,500 entries with bodies of mixed sizes (some 20 KB), Paid, `limit=1000`: pages of 1,000, 1,000, 500; `hasMore` true with `nextOffset` 1,000 and 2,000, then `hasMore: false` and no `nextOffset`. The same with `html=1`, with `expand`, and on Free (`limit=1000` lowered to 100: 25 pages of 100).
- present.test.ts `the projection presents the same page`: a collection with every field type, entries with absent fields, a `list` of images, and a `json` field holding a nested `null` (`{"a": null, "b": [null]}`). The presented items with projection equal those from full rows, at limits 10 and 1,000. Names that are not fields never reach the SQL (a name with a quote is dropped).
- list-order.test.ts `pages that follow nextOffset equal pages of 100`: 2,500 entries, 600 of them sharing one `publishedAt`, for the default order, `sort=-publishedAt`, and `sort=price,-title` where a third of the entries have no `price`. On Paid, the ids read by following `nextOffset` from `limit=1000` equal those of 25 pages of 100.
- html.test.ts (new):
  - `markdown is source by default`: a list and a single GET have `data.body` as source and no `html` key.
  - `html=1 gives html only`: `html.body` is the rendered HTML with current media URLs; `data.body` is absent; other fields are unchanged; `fields=title&html=1` has `html: {}`.
  - `expanded entries follow html`: with `expand` and `html=1`, the expanded entry's Markdown is only in its `html`.
  - `write answers carry no html`: POST, PATCH, PUT, publish, unpublish, review and restore.
  - `the default list renders nothing`: a spy on the renderer sees no call for a list without `html=1`.
  - `server pages, the preview page, /api/render and feeds still render Markdown` (as in 0.18).
- render tests (core.js, embed, lib):
  - `requests carry html=1` for lists and entries.
  - `the built-in list shows rendered Markdown`: a list with `data-fields="title,body"` and no template inserts `html.body` as markup.
  - `a list makes one request`: a fake API that answers fewer items than `data-limit` with `hasMore: true` gets exactly one request, and the page shows what it answered; "Load more" continues from `offset + items.length`.
- http.test.ts:
  - `public list with limit=1000`: on Paid, 1,000 items, `hasMore`, a weak `ETag`, `public, max-age=60`, and 304 on `If-None-Match`; on Free, `limit: 100` and 100 items. `GET /api/media?limit=500` answers `limit: 100` on both plans.
  - `on/off query parameters`: for `html`, `total` (entries and media), `force` and `new`: `1` and `true` turn it on, `0` and `false` off, and `yes`, `2`, `` and a bare name give `400 bad_request` naming the parameter and the accepted values.
  - `unknown query parameters are refused`: `?order=-publishedAt` on a list, `?limit=1` on a single GET, `?foo=1` on the media list give `400` naming the parameter; `?_=123` is ignored; the requests `embed.js` builds pass.
- rows-read.test.ts `whole collection in pages of 1000`: on Paid, reading 3,000 entries reads at most ~1.1 × (sum of offset + limit + 1) rows; the numbers are recorded locally.
- mcp.test.ts:
  - `list_entries accepts limit 1000 and returns nextOffset` (Paid); on Free it answers `limit: 100`.
  - `tool texts carry the site's numbers`: the `list_entries` `limit` description, the `save_entries` description and the instructions say 1000 on Paid and 100 on Free.
  - `MCP never returns html`: `list_entries`, `get_entry` and the write tools return source and no `html`; `list_entries` has no `html` input.
  - `save_entries creates only with create`.
- batch.test.ts (new):
  - `creates and updates in one call`: `result` per item in request order, stored data and slugs, `createdBy` the caller.
  - `slug without create is not_found`: nothing is saved; the item's error is `not_found` with the `"create": true` hint; a former slug's hint names the entry's id.
  - `create upserts by slug`: an absent slug creates, a present one updates, a slug that is only a former slug creates and takes it, a slug held by a trashed entry is `conflict`.
  - `create with id is refused`, `create must be a boolean`.
  - `resending the same batch changes nothing`: every item `unchanged` (`create` items included), no new revision, `updatedAt` kept, rows written 0.
  - `merge equals PATCH` (parity): the same patch through PATCH and through the batch on twin entries gives equal data, revisions and errors. The same for create vs POST, publish vs `publish_entry`, unpublish vs `unpublish_entry`.
  - `data and status in one item` (Controller's call): a combined item ends in the same entry state as PATCH then publish (data, status, dates, review flag), but with **one** revision instead of two. A required field missing from the merged data fails a combined publish item and not a combined draft item. A combined `"draft"` item on a published entry equals PATCH then unpublish, with one revision. Errors come in PATCH order, then the publish checks.
  - `one invalid item saves nothing`: entries, revisions, former slugs and `MAX(updated_at)` are unchanged; `error.items[0].index` is right; `issues` paths start with `items[<i>]`; the status is 422.
  - `permissions per item`: a contributor saves own drafts. Another's draft, a published entry, or `status: "published"` refuses the whole batch with `forbidden` in `items`. A reader is `forbidden` before the collection is named.
  - `unique values`: a duplicate inside the batch flags both items; a value another entry holds is flagged; a swap is refused with the two-batch hint; the per-field statement uses `entries_unique_<f>` (`EXPLAIN QUERY PLAN`).
  - `the same entry twice`, `neither id nor slug`, `unknown item property`, `0 items, and one more than the max` (Free: 101 refused with the hint naming 100; Paid: 1,000 saved, 1,001 refused with the hint naming 1,000), `single collection refused`, `body over 10 MB`.
  - `publish and schedule through status`: required fields enforced, a future `publishedAt` hidden from the public until then, a passed `unpublishAt` refused, the review flag cleared, `"draft"` unpublishes and keeps the dates.
  - `references`: a missing reference is an item issue; a draft reference warns with the `items[i]` prefix; a reference to an entry the same batch publishes does not warn; `warnings` is `[]` when there are none.
  - `a change between check and write saves nothing`: a db proxy runs a concurrent UPDATE (and, separately, takes a unique value or a `create` item's slug) before the write batch. The answer is 409, and none of the 100 items is written. The same test runs on miniflare in CI; real D1 is acceptance step 6.
  - `the webhook sees one change`: a tick after a 100-item batch sends one POST.
- round-trips.test.ts `a batch of 100 makes 3 round trips` (and of 1,000 on Paid); `a list page is one statement` (two with `total=1`, in one batch).
- d1.test.ts `batch 503 retrySafe`: a transient error in the check batch gives `retrySafe: true`, in the write batch `false`, with the batch hint.

CLI (`cli/test/`):

- commands.test.ts `entries batch sizes batches from the site`: with `/api/me` answering `limits.batch: 100`, a 250-item file makes 3 requests of 100, 100 and 50; with 1,000, one request of 250; with no `limits` (an older Worker), batches of 100; items whose JSON passes 10 MB together are split into more batches. With batches of 100, a failure in the second stops there, sends no third, prints file-numbered items and `Saved: items 1–100 (batches 1–1 of 3). Not saved: items 101–250.`, with exit 1; `--json` carries `saved`. `-` reads stdin. A file that is not a JSON array is an error before any request.
- commands.test.ts `entries list prints More with nextOffset`.
- client.test.ts `entries batch resends a 503 even when retrySafe is false` (up to 3 times); other writes do not.
- upgrade-notes.test.ts:
  - `upgrade notes match the CHANGELOG` (above): 0.18.0's five bullets and 0.19.0's, with `render: true` on the bullets that name `` `femtocms/render` ``.
  - `notes between two versions`: 0.17.1 → 0.19.0 gives 0.18.0's and 0.19.0's notes; 0.18.0 → 0.19.0 gives only 0.19.0's; 0.15.0 → 0.19.0 gives both and the "before 0.18.0" line; 0.19.0 → 0.19.0 gives none; an unknown version gives all, with the "could not read" line.
- deploy.test.ts `upgrade prints action needed after Updated`: a fake `/api` answering 0.17.1 gives the 0.18.0 and 0.19.0 lines and the render line; with `--json`, `from`, `to` and `actionNeeded`; an `/api` that fails still upgrades and prints every note.
- deploy.test.ts `deploy prints notes only when production answered a version`: a saved profile whose `/api` answers 0.18.0 prints the 0.19.0 lines; a first deploy, or a profile whose `/api` fails, prints no notes and no "could not read" line.
- plan detection (`cli/test/`):
  - `detectPlan reads workers_paid at account scope`: a fake cf answer with `workers_paid` / `account` / `Paid` is Paid; `teams_free` with `state: "Paid"`, a zone-scoped `free`, `workers_paid` with another state or scope, an empty list, a failing cf and unreadable output are Free (the last two with a reason).
  - `deploy and upgrade write PLAN`: the Build Output's `worker.config.json` has `PLAN` `{ type: "text", value }` with the detected plan, and the profile saves `site.plan`; `--plan paid` skips detection; `--plan pro` is refused before cf is called; a failed detection prints the `--plan paid` hint and deploys `"free"`; `upgrade --json` has `plan`.
  - `the webhook keeps PLAN`: `applySchedule`'s Build Output carries the profile's `site.plan` (`"free"` when the profile has none).
  - `dev uses the Paid caps`: the local runner's bindings have `PLAN: "paid"`, and `dev --plan free` gives `"free"`.

Gate: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Docs and CHANGELOG

- docs/reference.md: the wording section above, in these places:
  - "Reading a whole collection" and the browser example (with `html=1`, one request of 20); the sentence "Markdown fields come back twice" goes.
  - HTTP API: the list parameters (with the plan's maxima); `html=1` on the single GET; the on/off rule; unknown parameters; `POST /api/:collection/batch` in the Entries line, with its body, answer and error; `GET /api/me` with `plan` and `limits`.
  - Deploy and dev: the Workers plan (how it is detected, `--plan`, what local `dev` uses, that only the CLI sets it).
  - A new "Saving many entries at once" subsection under "Entries, drafts and publishing".
  - MCP table: `save_entries` under Entries, all roles, with the destructive hint noted.
  - CLI table: `entries batch`, and the `entries list --limit` text.
  - "Upgrade": the notes, `--json`, and what to do about `femtocms/render`.
- README: `entries batch` in the commands table; one sentence that `upgrade` prints what else to change; one that the site's list and batch maximums follow its Workers plan.
- CLI guide and MCP instructions: the bulk-change line.
- CHANGELOG 0.19.0:
  - `### Action needed` (first; these bullets become the 0.19.0 notes word for word):
    - "Markdown fields no longer come as HTML unless asked. Where you show Markdown as HTML, add `html=1` to `GET /api/<collection>` and `GET /api/<collection>/<id>`: the HTML is then in `html.<field>`, and `data.<field>` is left out. Without `html=1`, a Markdown field is only its source in `data.<field>`."
    - "If your own Worker renders pages with `femtocms/render`, upgrade it together with the Worker. An older renderer shows Markdown fields as source text."
    - "On/off query parameters (`html`, `total`, `force`, `new`) take `1`, `true`, `0` or `false`, and any other value is a `400`. `force` and `new` used to read anything but `1` as off."
    - "`GET /api/<collection>`, `GET /api/<collection>/<id>` and `GET /api/media` refuse query parameters they do not know (`400`). Names that start with `_` are still ignored. Remove other stray parameters from your scripts."
  - "Added": the site's Workers plan (detected at `deploy` and `upgrade`, `--plan`, reported by `GET /api/me`); `limit` up to 1,000 on Workers Paid (100 on Free), with `nextOffset`; `html=1`; the batch endpoint with `save_entries` and `entries batch` (`"create": true` to create; up to 100 items on Free, 1,000 on Paid); the upgrade notes.
  - "Changed": Markdown source by default and HTML only with `html=1`; MCP tools and write answers return no HTML; the built-in list shows Markdown as HTML; the on/off rule; unknown parameters refused; lists with `fields` read only the named fields from D1; a default list renders no Markdown (with the measured CPU).

## Acceptance on real Cloudflare (controller, after the final review)

Throwaway site `femtocms-accept019-<suffix>` only; `femtocms-site` and `daiwa-cms` untouched. Record the date, the region of D1, and where the client runs. CPU is read with `wrangler tail` (`cpuTime`); "p50/p90" means over at least 20 requests.

**The acceptance account is on Workers Paid** (controller, 2026-12-17). So the Paid caps are measured directly. The Free caps are measured on the same site after `upgrade --plan free`: that checks the caps and the CPU a Free page or batch uses, but the account keeps Paid's limits, so a Free request that would pass 10 ms is not stopped. Whether Cloudflare would stop it on a real Free account can only be estimated from the CPU numbers (step 4).

1. `npx femtocms@0.15.0 deploy --name femtocms-accept019-<suffix>`, then seed ~3,600 entries with `d1 execute --remote`: 2,630 products of ~2.2 KB (`title`, `code` unique, `price`, `category`, `photo`, `body` Markdown), 400 news posts with ~1 KB Markdown bodies and 400 with ~5 KB bodies (in two collections, or told apart by a filter), and a `maker` reference on products for `expand`.
2. `upgrade` with the branch build. Check the plan line (`Workers plan: Paid (detected): …`), that `GET /api/me` answers `plan: "paid"` with `limits: { list: 1000, batch: 1000 }`, and that `Action needed (production ran 0.15.0, now 0.19.0)` lists the 0.18.0 and 0.19.0 notes, the render line, the "before 0.18.0" line and no php line, and that `--json` (a second run prints nothing) has `plan`, `from`, `to` and `actionNeeded`. Record the migration's rows written.
3. **Paid caps, lists.** Public reads, no key, with `_=<n>` changing on every request, cold (the first request after a deploy) and warm, at `limit=1000`:
   - `fields=title,code,price`;
   - full product rows;
   - `html=1` on the 1 KB and on the 5 KB news (0.18.0 measured an `html` list of 100 at 12 ms median and 25 ms p90);
   - products with `expand=maker`.

   Record p50/p90 CPU, wall time, bytes uncompressed and on the wire (`Accept-Encoding: gzip, br`; `Content-Encoding`), rows read, and that each page holds 1,000 items. Then read the whole product collection with `?fields=title,code,price&limit=1000`, following `nextOffset`, vs the 0.17 pattern `limit=100` × 27: requests, wall time, bytes and rows read in total (expected 3 requests, ~870 KB uncompressed, ~5,600 rows). Check `?total=yes` and `?order=x` give 400, and `?_=1` does not.
4. **Free caps, lists.** `upgrade --plan free` (the plan line says `(--plan)`; `/api/me` says `free`, 100/100). The same requests at `limit=1000` answer `limit: 100` and 100 items. Record p50/p90 CPU for each, and a default list (no `html`) of the 1 KB news at `limit=100` against 0.18.0's 12/25 ms (this number goes into the CHANGELOG). Report to the owner every warm p90 above 10 ms: that request would fail on a real Free account. Then `upgrade` without `--plan` again: the plan line says `Paid (detected)`.
5. **Writes, Paid caps,** owner key: 100 single `PATCH`es of `price` (sequential) vs one 100-item batch on another 100 products, and one 1,000-item batch on 1,000 other products. Record wall time, rows read and written, CPU, and errors for each (the 1,000-item batch must stay well inside D1's 30 s and report its statement count). Then all 2,630 prices +3 % through `entries batch --file` (3 requests of up to 1,000): wall time, rows written, errors; every price checked, and revisions grown by 2,630. Run the same file again: all `unchanged`, ~0 rows written. A batch of 3 new products with `"create": true` creates them; the same 3 without `create` (other slugs) is `not_found` and saves nothing.
6. **Writes, Free caps** (`upgrade --plan free`): a 101-item batch is refused with the hint naming 100; a 100-item batch of price changes: CPU p50/p90 over 20 runs (on other products each time), to compare with 10 ms; `entries batch --file` sends batches of 100. Then `upgrade` back to Paid.
7. All or nothing on real D1:
   - a batch whose item 57 is invalid writes nothing (count revisions, `MAX(updated_at)`);
   - a batch whose guard fails at item 99 writes nothing (change item 99's entry between check and write with a debug delay, or by a parallel single write in a loop until it lands);
   - a batch with a duplicate slug of another entry gives 409 and writes nothing.
8. Load: 4 `entries batch` runs in parallel on disjoint products. Record 503s and whether the CLI's resend finished them; expected: no lost or doubled writes.
9. Size: a create batch near the 10 MB cap (100 items of ~100 KB, and 1,000 of ~10 KB) succeeds, or fails with a clear error that is recorded (it settles whether the cap must be lower); `entries batch` with a file whose items pass 10 MB together splits them.
10. Pages: a served page and an `embed.js` page with a news list (`data-limit="20"`, 5 KB bodies) show 20 items with rendered bodies from one request each; an article page renders its body.
11. Webhook: set a receiver, run one 1,000-item batch, check exactly one POST; `GET /api/me` still says `paid` after `webhook` set and clear.
12. `femtocms destroy --confirm femtocms-accept019-<suffix>`, then check that the Worker, D1 and R2 are gone.

## Owner answers

Answered on 2026-12-17. All are now owner decisions.

1. **No backfill of older releases' notes (owner).** The notes start at 0.18.0, and a production older than that gets a pointer to the CHANGELOG.
2. **Unknown query parameters on the three reads are refused (owner),** with `_`-names ignored (item 3). It catches guessed parameter names (`order`, `per_page`, `draft`). Scripts that send stray parameters break, so it goes in `### Action needed`.
3. **Caps by the Workers plan, no page budget (owner).** See "Revision 2026-12-17" and item 6. Detection by `rate_plan.id` `workers_paid`, `rate_plan.scope` `account`, `state` `Paid`; a failed detection is Free with a `--plan paid` hint; only the CLI sets the plan.

## Open points for the owner

These follow from the revision. None blocks the build; each is a risk the owner accepts or answers.

1. **A downgrade between upgrades.** A site whose account goes from Paid to Free keeps the Paid caps until the next `deploy` or `upgrade`. Until then a 1,000-entry page or batch on it can stop at Free's 10 ms CPU limit (Cloudflare error 1102). The research note had advised against raising caps from a stored plan for this reason; the owner chose the stored plan with re-detection at every `upgrade`.
2. **Very large entries on a Paid page of 1,000.** With no budget, a page is `limit` rows whatever their size. 1,000 rows of ~50 KB reach D1's 50 MB result limit, and the Worker holds them all in memory (128 MB). Such a request fails with an error instead of a shorter page. The docs advise a smaller `limit` or `fields` for large entries.
3. **Free pages with `html=1`.** On Free, a page of 100 with `html=1` costs what it did in 0.18 (12 ms median, 25 ms p90 for 1 KB bodies), so some such pages can still pass 10 ms. 0.19.0 does not make this worse and default lists get cheaper; acceptance step 4 records it.
4. **Free sites still need 27 requests for 2,630 entries,** close to the 50 subrequests of a Free Worker that reads them all (Why, item 1). Only Paid sites get the 3-request read.

## Left to the builder

- Where the plan's caps live in the Worker, and how the CLI reads the `cf accounts subscriptions get` output.
- The guard mechanism that aborts the D1 batch (proven on real D1).
- The planner's API and how the single routes use it.
- The exact projection SQL (`->` or `json()`).
- Whether `upgrade-notes.json` is generated from CHANGELOG.md or kept by hand.
- The CLI's output layout.
- Test file placement.

Rulings go in the plan's ledger.
