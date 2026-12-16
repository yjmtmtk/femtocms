# femtocms 0.19.0: read a collection in few requests, write many entries in one, Markdown HTML on request, upgrade notes — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lists of up to 1,000 entries kept inside a CPU/size budget (`hasMore` + `nextOffset`), Markdown as HTML only with `html=1`, one rule for on/off query parameters and `400` for unknown ones on the three reads, an all-or-nothing `POST /api/<collection>/batch` (MCP `save_entries`, CLI `entries batch`), and `upgrade`/`deploy` printing the CHANGELOG's "Action needed" notes.

**Architecture:** The list page statement wraps today's inner query (unchanged WHERE/ORDER BY/LIMIT/OFFSET) in a window that sums a per-row cost computed by D1, so the Worker receives only the rows within the budget (`worker/src/core/budget.ts` holds the constants and the cost SQL); `fields` is projected in SQL with `json_object`. Presentation renders Markdown only when asked; the shared renderer (`render/core.js`) asks with `html=1`, reads HTML for absent Markdown data, and fills a short page up to `data-limit`. Single writes are refactored onto one per-item planner and statement builder (`worker/src/core/write-plan.ts`); the batch (`worker/src/core/batch.ts`) plans every item against one read batch and one check batch, then sends one write batch whose guarded statements are each followed by an assertion that fails the whole D1 batch. The CLI ships `cli/assets/upgrade-notes.json`, checked against CHANGELOG.md by a test.

**Tech Stack:** TypeScript, Cloudflare Workers (Hono), D1 (SQLite window functions, `json_each`, `json_object`), vitest (+ `@cloudflare/vitest-plugin` for `worker/test`, happy-dom for `worker/test-dom`), linkedom, commander CLI, MCP SDK, zod.

**Spec:** `docs/superpowers/specs/2026-12-16-femtocms-0-19-0-read-write-design.md` (final, HEAD 4a3d5a9) and its appendix `docs/superpowers/specs/2026-12-16-femtocms-0-19-0-ai-misreading-check.md`. Read the whole spec; every **(owner)**, **Builder's call** and **Controller's call** binds unless the ledger below rules otherwise. The spec's "Docs and tool wording" section is exact copy: use its texts word for word.

## Global Constraints

- Gate before the final review: `npm run build:worker && npm run typecheck && npm test && npm run build` (about 26 "Network connection lost" lines in the test output are known noise; CLI tests need `npm run build` first).
- Code, comments, docs, messages and CHANGELOG in English. CHANGELOG entries go under a new `## Unreleased` heading above `## 0.18.1 (2026-12-16)`, with `### Action needed` first (the 0.18.0 format). The version bump, the release date and the measured numbers are the controller's. Every commit message ends with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- `limit` (owner): "`limit` is 1–1000 for every list. The default stays 10. A larger value is lowered to 1000." A value below 1 is raised to 1; a non-integer is `400`. The response's `limit` is the limit used. Media lists keep a maximum of 100 (own constant in `media.ts`).
- Paging (owner): "The answer always carries `hasMore`. When `hasMore` is true, it always carries `nextOffset` (= `offset + items.length`), and the page always holds at least one item." No `nextOffset` when `hasMore` is false. "The budget is internal": docs say only "may return fewer".
- Budget scope: HTTP, MCP `list_entries`, CLI `entries list`, staff lists. **No budget** for site pages, `POST /api/render`, the preview page, feeds and the sitemap (the server's own rendering).
- Markdown (owner): default = source only in `data.<field>`, no `html` key. `html=1` = HTML only in `html.<field>`, `data.<field>` left out; `html` is `{}` when no Markdown field is shown. Same for the single-entry GET (with or without `preview`). MCP never returns HTML and has no option. Write answers (POST, PATCH, PUT, publish, unpublish, review, restore) carry no `html`. The CLI has no HTML option. Markdown inside a `list` field stays source in both modes.
- On/off (owner): "`1` and `true` mean on. `0` and `false` mean off. Leaving the parameter out means off." Anything else, an empty value and a bare name included, is `400 bad_request`: message `Invalid <name> (received "<value>")`, hint `<name> is on or off: use <name>=1 (or true) for on, <name>=0 (or false) for off.` It applies to exactly `html`, `total` (entries and media), `force` (`DELETE /api/media/:id`), `new` (`POST /api/media`).
- Unknown query parameters (owner): `GET /api/<collection>`, `GET /api/<collection>/<id-or-slug>` and `GET /api/media` refuse a name they do not know (`400 bad_request`, `Unknown query parameter "<name>"`); names starting with `_` are ignored. Accepted: list `limit, offset, sort, filter[<field>], fields, expand, status, total, html`; entry `fields, expand, html, preview`; media `limit, offset, total, md5, size`. Other routes keep ignoring unknown names.
- Batch (owner): 1–100 items, all or nothing; 0 or more than 100 is `bad_request` with hint `Send them in batches of 100; the CLI's entries batch does this for you.` A slug item without `create` whose slug no live entry holds is `not_found` with hint `No entry has the slug "<slug>". To create a new entry with it, add "create": true to the item.` `create` on an `id` item is `bad_request` `create cannot be used with id`, hint `To create an entry, name it by slug with "create": true.` Body cap 10 MB. `single` collections refused: `Collection "<name>" is a single collection, so batch cannot be used`, hint `For a single collection, use PUT /api/<name>.` Permissions identical to single writes.
- Embeds (Builder's call): `embed.js` and `femtocms/render` still clamp `data-limit` to 1–100 and fill a short page from `nextOffset`, at most 10 follow-up requests per list.
- Upgrade notes (owner): from 0.18.0, no backfill; a production older than 0.18.0 gets `Releases before 0.18.0 list what to change only in the CHANGELOG: https://github.com/yjmtmtk/femtocms/blob/main/CHANGELOG.md`. Advice only: nothing in reading or printing the notes can fail `upgrade` or `deploy`.
- Anti-goals (spec, verbatim): "A batch that saves some items and not others, or that answers "saved" for an item that was not." "A batch that lets a role do to one entry what the single write would refuse (a contributor changing what the public sees, above all)." "A misspelt slug in a batch that creates a stray entry." "A large page that skips, repeats or reorders entries compared with pages of 100." "A page with `hasMore: true` and no items, or a `nextOffset` that does not move forward." "A public page that gets more than 100 entries from its embed, or that shows fewer entries than its `data-limit` because the server shortened a page." "An API answer whose `data.<field>` holds HTML for a Markdown field (an AI would save it back)." "An upgrade that fails, or stops early, because of the notes. They are advice."
- Non-goals (owner): no keyset paging, no raised media limit, no server-side expressions, no delete/trash/restore in a batch, no batch on `single`, no HTML option for MCP, no text-length filter, nothing from the spec's Non-goals list. No new dependencies. Never commit `dist/` or `worker/src/public/embed.client.js`.
- Statements: values are bound, id/slug/value lists go in as JSON arrays (`json_each`); D1's 100 bound parameters and 100 KB per statement hold for every statement a batch sends.

## Review Focus

1. **A built-in linked list row (`data-href`) showing a Markdown field whose HTML contains links.** Putting that HTML inside the row's `<a>` nests anchors, which browsers re-parse into broken rows. Expected: the Markdown `div` sits after the link inside the `<li>`, never inside an `<a>`. Task 3 test `a Markdown field in a linked built-in row sits after the link`.
2. **"Load more" after a filled first page.** The first render asks again from `nextOffset` until it holds `data-limit`; the pager must continue from the offset after every item shown, with no repeat or gap. Task 3 test `load more continues after a filled page`.
3. **Sorting by a JSON field where some entries lack the value, with the budget cutting inside a tie group.** The window must order exactly like the inner query (NULLs last, `id` last). Expected: following `nextOffset` gives the ids of pages of 100. Task 4 test `pages that follow nextOffset equal pages of 100 for sort=price,-title with absent prices`.
4. **Batch bodies of the wrong shape:** `items` not an array, an item that is not an object, `data` that is an array/string/number. Expected: `bad_request` for the body and per-item `validation_failed` (the single write's `data` error) inside `error.items`, never a 500 and nothing written. Task 7 test `malformed items are item errors, not 500s`.
5. **Two items ending with the same slug through different routes** (one names entry A by slug `x`, another renames entry B to `x`; or a `create` item and a rename). Expected: both items get the in-batch unique issue on `slug`, nothing is written. Task 7 test `two items that end with the same slug are both refused`.

## Decisions the spec left to the builder (ledger)

Each ruling binds the tasks; the controller relays the ones marked **(attention)** to the owner.

1. **(attention) The failed batch answers `422`, not `400`.** The spec writes "400 validation_failed", but every `validation_failed` in femtocms is 422 (`STATUS` in `worker/src/core/errors.ts`), and a code whose status depends on the route would break the one-code-one-status rule clients rely on. The answer is `422` with code `validation_failed` whatever the item codes are; docs say `422`. The spec's "one fixed status and code" is kept.
2. **(attention) Item check order.** A single write checks the role before the target only where the role needs no row (`assertStaff`, `assertCanCreate`, `assertCanPublish` on publish/unpublish). Per item the batch runs: shape errors (`create` with `id`, unknown properties, neither id nor slug) → a create item's `assertCanCreate(status)` → target (`not_found`, trash `conflict`) → `assertCanEdit` on the row → `assertCanPublish` when the status changes → PATCH order (slug and dates, the patch's types and refs, merged data, unique values) → publish checks. This is what "permission, then target" can mean when the edit permission needs the row.
3. **(attention) Body errors wait for the key.** The read batch needs the parsed body, so the route checks `Content-Length` (> 10 MB → `payload_too_large`) before reading, reads and parses; a parse/shape error of the body is held, round trip 1 runs with only the key and the collection, and the held error is thrown after `assertStaff`, the unknown-collection and the `single` checks. A 413 may therefore reach a caller without a key; nothing else does.
4. **(attention) `upgrade-notes.json` is kept by hand** and the test maps the `## Unreleased` section to the one note version that has no `## <version>` heading (at most one such version, above every released heading). At release the controller renames the heading; the test keeps passing.
5. **Cost SQL** uses `length(CAST(<expr> AS BLOB))` everywhere (no `octet_length` probing). Expanded references cost `EXPAND_COST` each: `COALESCE(json_array_length(data, '$.<f>'), 0)` for `multiple`, `(json_type(data, '$.<f>') = 'text')` otherwise.
6. **Budget constants** live in `worker/src/core/budget.ts`, provisional until acceptance step 3: `PAGE_BUDGET = 1_000_000`, `ENTRY_COST = 300`, `HTML_WEIGHT = 30`, `EXPAND_COST = 3_000`, with a comment naming the run that set them. Tests compute expectations from the exported constants, never from literal counts.
7. **Page statement:** inner columns are the entry columns (`data` or the projection aliased `fdata`, never `data`, so ORDER BY and WHERE keep reading the stored column), the order keys as `k1 … kn` (the same expressions `orderSql` sorts by; the draft/pending unary `+` stays in the inner ORDER BY only), and `cost`. The window orders by `k1 … kn` with the same directions and `IS NULL` prefixes. The budget is an inlined integer (like LIMIT), not a bound value; with the budget off the `WHERE n = 1 OR run <= …` filter is left out and nothing else changes.
8. **Markdown rendering moves out of the write path.** `presentIds` (lookups.ts) no longer renders Markdown or collects its link media (writes answer no HTML); `presentEntries` renders only with `html: true`. A Markdown field whose stored value is not a string has no HTML and stays in `data` with `html=1`.
9. **Renderer reads HTML for absent data.** In `core.js`, `lookup` returns `{ html }` (value undefined) when the last name is absent from a trusted entry's `data` but present as a string in its `html`; `data-if` counts it as present; filter and href placeholders do not see it. `requestSearch` adds `html=1` last (after `expand`) for lists and entries.
10. **Built-in list Markdown:** a Markdown field named in `data-fields` becomes `div.fcms-body.fcms-field-<name>` filled with the HTML; in a linked row it is appended to the `<li>` after the `<a>` (Review Focus 1). List items are trusted as they are (no untrusted copy).
11. **Fill:** `loadList(page, req, offset)` in `core.js`. Follow-ups ask for the remaining count (`limit - held`) from the next offset = `body.nextOffset` when it is a number above the current offset, else `offset + items.length` (an older Worker). It stops when it holds `req.limit`, on `hasMore` false, on an empty page, or after 10 follow-ups. `Loader` gains `offset?: number`; `requestKey(req, offset?)` matches `requestSearch`.
12. **Guard mechanism:** every guarded INSERT/UPDATE in the batch's write batch is followed by `SELECT json(CASE WHEN changes() = 1 THEN '0' ELSE 'x' END)`; a malformed-JSON error (`/malformed JSON/i`) or `UNIQUE constraint failed` from the write batch is a `409 conflict` (`An entry changed while the batch was being saved, so nothing was saved`, hint `Read the entries again and send the batch again.`). The Worker then reads the target rows once by id to list changed items in `error.items` (code `conflict`) when it can.
13. **Unique values in a batch:** one check statement per unique field for all items' values: `SELECT e.id, e.slug, e.deleted_at, json_extract(e.data, '$.<f>') AS v FROM entries e WHERE e.collection_id = ? AND json_extract(e.data, '$.<f>') IN (SELECT value FROM json_each(?))`; a holder whose id is the item's own entry does not count. Slugs and unique values are compared on each item's **resulting** value (Review Focus 5). The by-slug read of round trip 1 covers every slug an item names **or sets** (a rename too), so a slug another entry holds is an item error before anything is written (item code `conflict`, today's slug texts) and the database's UNIQUE constraint only ever fires in a race.
14. **Unchanged items:** `sameContent(row, change)` on the planned change → `result: "unchanged"`, no statements, not in the prune list.
15. **Warnings after the batch:** a copy of the lookups in which entries the batch publishes or unpublishes carry their new status and dates; `draftRefWarnings` runs on it for every item whose result is published; each text is prefixed `items[<i>] (<slug or id>): `.
16. **`FemtoError` gains `items?: ItemError[]`** (`{ index: number; code: ErrorCode; message: string; issues?: Issue[]; hint?: string }`, `index` 0-based in the request) and `errorBody` copies it. The flattened `issues` prefix each path with `items[<i>].`, and an item error without issues contributes one issue `{ path: "items[<i>]", message: <its hint or message> }`.
17. **CLI batch failure:** `ApiError` gains `items?` (as above), `details?: string[]` (human lines printed after the issues, before the hint) and `extra?: Record<string, unknown>` (merged into the `--json` error). `entries batch` prints `  item <n> (<id or slug>): <message>` per failing item (1-based place in the file) with its issues indented under it, then the spec's `Saved: …` line; `--json` carries `items` with 0-based file indexes and `saved: { items, batches }`.
18. **MCP `save_entries` items** are `z.looseObject` with the known properties typed, so the core (not the schema validator) refuses unknown properties with `items[<i>].<name>`; `status` is listed only for roles that may publish, and a contributor's `status` still reaches the core and is refused there.
19. **`deploy --json` is unchanged;** its notes go through `log` (stderr with `--json`). `Provisioned` gains `previousVersion: string | null`, read from `<saved profile url>/api` before migrating.

---

### Task 1: One rule for on/off query parameters; reads refuse unknown names

**Files:**
- Modify: `worker/src/core/query.ts` (`parseListParams`, new `onOff`, new `assertKnownParams`, `ListParams.html`), `worker/src/http/routes.ts` (`GET /media`, `POST /media`, `DELETE /media/:id`, `GET /:c`, `GET /:c/:id`)
- Test: `worker/test/http.test.ts`, `worker/test/query.test.ts`

**Interfaces:**
- Produces (`query.ts`): `onOff(query: URLSearchParams, name: string): boolean`; `type ReadKind = "list" | "entry" | "media"`; `assertKnownParams(query: URLSearchParams, kind: ReadKind): void`; `ListParams.html?: boolean` (parsed by `parseListParams` and `listParamsFrom`, used from Task 2 on).

- [ ] **Step 1: Write the failing tests** in `http.test.ts`:
  - `on/off query parameters`: for `GET /api/<c>?total=`, `?html=`, `GET /api/media?total=`, `DELETE /api/media/:id?force=` and `POST /api/media?new=`: `1` and `true` act as on, `0` and `false` as off (for `force`: `false` on a used item is still refused; for `new`: `false` dedupes), and `yes`, `2`, the empty value and a bare name give 400 `bad_request` with message `Invalid force (received "yes")` (per name) and the Global Constraints hint.
  - `unknown query parameters are refused`: `?order=-publishedAt` on a list, `?limit=1` on a single GET, `?foo=1` on the media list → 400, message `Unknown query parameter "order"` (etc.), hint naming the accepted names; `?_=123` and `?_cb=x` are ignored on all three; `GET /api/<c>/<id>?preview=<valid token>&fields=title` passes; the list and entry requests `createRenderer({ document: null }).requestKey` builds (with a filter, `expand` and, from Task 3 on, `html=1`) answer 200.
  - Change `after and before are not list parameters any more: they are ignored like any unknown query parameter` to expect 400 `Unknown query parameter "after"`.
  - `query.test.ts`: `parseListParams` reads `html=1` as `{ html: true }`, `html=false` as `{ html: false }`.
- [ ] **Step 2: Run** `npx vitest run worker/test/http.test.ts worker/test/query.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `onOff` throws the Global Constraints error; `parseListParams` reads `total` and `html` through it (the old `total` hint goes). `assertKnownParams` uses the three name sets (a `filter[` prefix counts for lists; `_` names skipped); its hint is `This request takes: <names, comma-separated> (names that start with _ are ignored).` Routes call `assertKnownParams` before parsing (list route `"list"`, entry route `"entry"` in both the preview and normal branches, media `"media"`); `force` and `new` use `onOff`.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS (fix only expectations that pinned the old `total` hint or ignored stray names; the embed and `femtocms/render` send no other names).
- [ ] **Step 5: Commit** `feat: one on/off rule for query parameters; list, entry and media reads refuse unknown names`

### Task 2: Markdown HTML only with `html=1` (server side)

**Files:**
- Modify: `worker/src/core/present.ts` (`ApiEntry.html` optional, `PresentOpts.html`, `shapeEntry`, `presentEntries`, `presentWith`, `readCollectionEntries`), `worker/src/core/lookups.ts` (`presentIds`), `worker/src/core/entries.ts` (`shownIds`), `worker/src/http/routes.ts` (`GET /:c/:id` passes `html`), `worker/src/core/preview.ts` (`loadPreview` asks for HTML), `worker/src/public/preview-page.ts` (`renderValue`), `worker/src/site/loader.ts` (`coreLoader` forces `html: true` until Task 3 sends it)
- Create: `worker/test/html.test.ts`
- Test: `worker/test/present.test.ts`, `worker/test/preview.test.ts`, `worker/test/round-trips.test.ts`

**Interfaces:**
- Consumes: `ListParams.html` (Task 1).
- Produces: `PresentOpts = { fields?: string[]; expand?: string[]; html?: boolean }`; `ApiEntry.html?: Record<string, string>` (present only with `html: true`); `presentIds(ctx, fields, data): { media: Set<string>; entries: Set<string> }` (no `rendered`); `readCollectionEntries(ctx, collection, params, pre?)` passes `params.html` to presentation.

- [ ] **Step 1: Write the failing tests** in `html.test.ts` (HTTP through `app.request`, a collection with `title` text, `body` markdown, `gallery` list holding a markdown sub-field, `ref` reference):
  - `markdown is source by default`: list and single GET have `data.body` === the source and no `html` key; the list's `items[0]` too.
  - `html=1 gives html only`: `html.body` is the rendered HTML with the current `?v=` media URL for a `/media/<id>` link; `data.body` absent; `data.title` unchanged; the `list` field's Markdown stays source; `fields=title&html=1` gives `html: {}`; a stored non-string in `body` stays in `data` and has no `html.body`.
  - `expanded entries follow html`: with `expand=ref&html=1`, the expanded entry's Markdown is only in its `html`; without `html=1` only in its `data`.
  - `write answers carry no html`: POST, PATCH, PUT (single), publish, unpublish, review request and withdraw, revision restore: no `html` key, `data.body` is source.
  - `the default list renders nothing`: `vi.spyOn` on `../src/core/markdown` `renderMarkdown` sees no call for `GET /api/<c>?limit=100` and one per distinct body with `html=1`.
  - `server pages, the preview page, /api/render and feeds still render Markdown`: a served page with an entry embed, `GET /preview/<token>` (the body's HTML is on the page), `POST /api/render`, `GET /feed/<c>`.
  - `round-trips.test.ts`: existing counts unchanged (a write with a Markdown media link makes no extra lookup).
- [ ] **Step 2: Run** `npx vitest run worker/test/html.test.ts worker/test/present.test.ts worker/test/preview.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** per ledger 8. `shapeEntry` gets `html: boolean`: with it, each shown Markdown field with a string value goes to `html` and is deleted from `data`; without it no `html` key. Expanded entries are shaped with the same flag. `renderValue` in the preview page reads `entry.html?.[f.name]` first for Markdown fields, then `data`, then `(empty)`. `presentWith` (write answers) never renders. Update the `present.test.ts` cases that expect `html` by default to pass `{ html: true }`.
- [ ] **Step 4: Run** `npx vitest run --project worker` and `npx vitest run worker/test-dom` — Expected: PASS (`worker/test-dom` uses fixture data and is unaffected).
- [ ] **Step 5: Commit** `feat: Markdown fields come as source unless html=1, which returns them only as HTML; writes render nothing`

### Task 3: The shared renderer sends `html=1`, reads HTML for absent data, fills `data-limit`

**Files:**
- Modify: `worker/src/render/core.js` (`requestSearch`, `requestKey`, `lookup`, `fill` data-if, `defaultNode`, `defaultTemplate`, `appendItems`, new `loadList`), `worker/src/render/core.d.ts`, `worker/src/render/document.js` (`renderListElement` through `loadList`), `worker/src/render/html.ts` and `worker/src/render/lib.types.d.ts` (`Loader` gains `offset`), `worker/src/render/lib.ts` (`restLoader`), `worker/src/site/loader.ts` (`coreLoader(ctx, preview)` uses `requestSearch(req, offset)`; drop Task 2's forced flag), `worker/src/public/embed.browser.js` (`renderElement`, `more` through `loadList`), every `spec/render/*.json`
- Test: `worker/test-dom/embed.test.ts`, `worker/test-dom/render-core.test.ts`, `worker/test-dom/render-lib.test.ts`, `worker/test-dom/render-fixtures.test.ts`, `worker/test/site-render.test.ts`, `spec/render/markdown-entry-and-list.json`

**Interfaces:**
- Consumes: the server's `html=1` (Task 2).
- Produces (`core.js` renderer): `requestSearch(req, offset?)` appends `html=1` last; `requestKey(req, offset?)`; `loadList(page: (req: ListRequest, offset?: number) => Promise<unknown>, req: ListRequest, offset?: number): Promise<{ items: unknown[]; more: boolean; next: number }>` (ledger 11; `next` = offset after the last item held); `type Loader = (req: RenderRequest, offset?: number) => Promise<unknown>`.

- [ ] **Step 1: Rewrite the fixtures.** In every `spec/render/*.json`, data keys gain `&html=1` (lists) / `?html=1` (entries without other query) as `requestKey` now gives them, and each answer drops `data.<field>` where `html.<field>` holds that field (the new API shape). `markdown-entry-and-list.json` becomes "a Markdown field is markup in an entry and in a default list": expected list row `<li class="fcms-item"><span class="fcms-title" data-field="title">Post</span><div class="fcms-body fcms-field-body" data-field="body"><p><strong>bold</strong> text</p></div></li>`.
- [ ] **Step 2: Write the failing tests:**
  - `render-core.test.ts`: `requests carry html=1 for lists and entries` (`requestKey` of a list = `/api/news?limit=5&sort=-publishedAt&html=1`; of an entry = `/api/news/a?html=1`; of a single collection = `/api/site?limit=1&html=1`); `a template reads HTML for a Markdown field absent from data` (`data-field="body"` gets `innerHTML`, `data-if="body"` keeps its node, an untrusted object of the same shape inside a `json` value stays text).
  - `embed.test.ts`: replace `default list markup shows a Markdown field as its source text, never as HTML` with `the built-in list shows rendered Markdown`; add `a Markdown field in a linked built-in row sits after the link` (Review Focus 1: no `a a` / no `div` inside `a.fcms-link`); `a short page is filled up to data-limit` (fake fetch returns 3 items per page with `hasMore: true, nextOffset`: `data-limit="5"` shows 5 after 2 requests, the second asking `limit=2&offset=3`); `filling stops after 10 follow-ups` (1 item per page, `data-limit="20"`: 11 requests, 11 items, "Load more" shown when `data-pager="more"`); `filling stops on an empty page`; `load more continues after a filled page` (Review Focus 2: `data-limit="5" data-pager="more"`, pages of 3: first render 5 items in 2 requests, a click asks from offset 5 and appends without repeats).
  - `site-render.test.ts` / `render-lib.test.ts`: `the server fills a short page` through `renderDocument` with a loader returning short pages; `restLoader` sends `offset` and `html=1`.
- [ ] **Step 3: Run** `npx vitest run worker/test-dom worker/test/site-render.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement** ledger 9–11. `renderDocument` and `embed.js` call `loadList` for the first page and keep `next` as the pager offset (`data-femtocms-offset`); `more()` calls `loadList` from the stored offset. `coreLoader`'s loader passes `offset` into `requestSearch`.
- [ ] **Step 5: Run** `npx vitest run worker/test-dom && npx vitest run --project worker && npm run typecheck` — Expected: PASS.
- [ ] **Step 6: Commit** `feat: embeds and femtocms/render ask for html=1, show Markdown in built-in lists, and fill short pages up to data-limit`

### Task 4: Lists of up to 1,000 within a budget, with `nextOffset`

**Files:**
- Create: `worker/src/core/budget.ts`, `worker/test/budget.test.ts`
- Modify: `worker/src/core/query.ts` (`MAX_LIMIT = 1000`, `buildListQuery`, `ListQuery`, `runPage` callers), `worker/src/core/entries.ts` (`listEntryRecords`, `ListResult.nextOffset`), `worker/src/core/present.ts` (`readCollectionEntries` opts), `worker/src/core/media.ts` (`MAX_MEDIA_LIMIT = 100`), `worker/src/core/feed.ts` and `worker/src/site/loader.ts` (budget off)
- Test: `worker/test/query.test.ts`, `worker/test/query-plans.test.ts`, `worker/test/list-order.test.ts`, `worker/test/rows-read.test.ts` (and its `pageRead` helper), `worker/test/round-trips.test.ts`, `worker/test/http.test.ts`

**Interfaces:**
- Produces (`budget.ts`): `PAGE_BUDGET`, `ENTRY_COST`, `HTML_WEIGHT`, `EXPAND_COST` (ledger 6); `costSql(c: Collection, opts: { fields?: string[]; html: boolean; expand?: string[] }): string` (ledger 5; data bytes are the whole `data`, or the named fields' `data -> '$.<f>'` bytes summed).
- Produces (`query.ts`): `buildListQuery(collection, params, role, now, opts?: { budget?: number | null }): ListQuery` (`budget` default `PAGE_BUDGET`, `null` = off); `ListQuery` unchanged in fields plus the new SQL shape (ledger 7).
- Produces (`entries.ts`): `ListResult = { items; limit; offset; hasMore; nextOffset?: number; total? }`; `listEntryRecords(ctx, collection, params, pre?, opts?: { budget?: boolean })` (`budget: false` turns it off).
- Produces (`present.ts`): `readCollectionEntries(ctx, collection, params, pre?, opts?: { budget?: boolean })`.

- [ ] **Step 1: Write the failing tests:**
  - `query.test.ts` `limit up to 1000 for every list`: `limit: 1000` → `limit: 1000` and the inner `LIMIT 1001`, with and without `fields`, `expand`, `html`; `5000` → 1000; `0` → 1; the SQL contains `ROW_NUMBER() OVER` and `run <= ${PAGE_BUDGET}`, and with `{ budget: null }` no `run <=`.
  - `query-plans.test.ts` `the page statement keeps today's inner plan`: for the default public order, `sort=-publishedAt`, a staff draft list and a filtered list, `EXPLAIN QUERY PLAN` of the full statement uses the same index as the 0.18 inner statement and shows no `TEMP B-TREE` for the inner scan.
  - `budget.test.ts`: `a heavy page returns fewer items` (300 entries of 5 KB data, `limit=1000`: `items.length` equals the largest n with n × (ENTRY_COST + row bytes) ≤ PAGE_BUDGET, computed in the test from the seeded rows, `hasMore` true, `nextOffset = offset + items.length`); `a page is never empty while hasMore` (one entry of 1.5 MB first: it comes alone with `hasMore` and `nextOffset: 1`); `html and expand make pages shorter` (same rows: fewer items with `html=1`, and with `expand=<multiple ref>`); `no nextOffset at the end`; `the server's own rendering has no budget` (a served page with `data-limit="100"` over 100 entries of 30 KB renders 100 items; the feed returns its full size).
  - `list-order.test.ts` `pages that follow nextOffset equal pages of 100`: 2,500 entries, 600 sharing one `publishedAt`, bodies of mixed sizes (some 20 KB) so the budget shortens pages; default order and `sort=-publishedAt`; plus Review Focus 3: `sort=price,-title` where a third of the entries have no `price`. Ids from `limit=1000` + `nextOffset` equal those of 25 pages of `limit=100` (read through `buildListQuery` with the budget off).
  - `rows-read.test.ts` `whole collection in pages of 1000`: 3,000 entries, read all with `limit=1000` following `nextOffset`, with light rows and with rows the budget shortens: page statements read at most 1.1 × Σ(offset + limit + 1); record the numbers in a comment. Update `pageRead` to find the statement by `ROW_NUMBER()` and `FROM entries WHERE collection_id`.
  - `round-trips.test.ts` `a list page is one statement` (two with `total=1`, in one batch).
  - `http.test.ts` `public list with limit=1000`: items, `hasMore`, weak `ETag`, `public, max-age=60`, 304 on `If-None-Match`; `GET /api/media?limit=500` answers `limit: 100`.
- [ ] **Step 2: Run** `npx vitest run worker/test/query.test.ts worker/test/budget.test.ts worker/test/list-order.test.ts worker/test/query-plans.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the statement of spec "SQL: the budget without reading rows it will not return" with ledger 5–7. `listEntryRecords`: `items` = first `limit` rows returned, `hasMore = fetched > items.length`, `nextOffset` only when `hasMore`. Feed and `coreLoader` pass `{ budget: false }`; HTTP, MCP and the CLI use the default. If the plan test shows the inner scan changed, use the spec's two-statement fallback (ids and costs, then the chosen rows by id) and record that in the ledger.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: lists take limit up to 1000; the server keeps each page within a budget and answers nextOffset`

### Task 5: `fields` is projected in SQL

**Files:**
- Modify: `worker/src/core/query.ts` (projection in the inner SELECT), `worker/src/core/entries.ts` (`toListRecord`)
- Test: `worker/test/present.test.ts`, `worker/test/rows-read.test.ts`

**Interfaces:**
- Consumes: `buildListQuery` (Task 4).
- Produces (`query.ts`): `projectionSql(c: Collection, fields: string[] | undefined): string | null` — `json_object('<f>', data -> '$.<f>', …)` over the named names that are fields of `c` (wrapped in `json()` if the test shows `->` values lose their JSON type), `null` without `fields` or with more than 63 fields; `ListQuery.projected: boolean`.
- Produces (`entries.ts`): `toListRecord(row, projected: boolean): EntryRecord` — with `projected`, `data` is parsed from `fdata` and top-level `null` keys are dropped (Controller's call).

- [ ] **Step 1: Write the failing tests** in `present.test.ts` `the projection presents the same page`: a collection with every field type (text, textarea, markdown, number, boolean, datetime, select, multi-select, image, multiple images, file, reference, multiple references, list of images, json), entries with absent fields and a `json` value `{"a": null, "b": [null]}`; for `fields` naming all of them, some of them, and a name that is not a field: the presented items via `readCollectionEntries` equal (deep equal and `JSON.stringify` byte-equal) those from full rows at limits 10 and 1,000 (full rows: a test-only `buildListQuery` call with `fields` cleared, presented with the same `PresentOpts`). `names that are not fields never reach the SQL`: `fields=title,x'y` gives SQL without `x'y`. `more than 63 fields read full rows` (`projected: false`).
- [ ] **Step 2: Run** `npx vitest run worker/test/present.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** per spec "Builder's call: project the named fields in SQL" and ledger 7; costs with `fields` count only the projected fields.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS; add to `rows-read.test.ts` a note that rows read with and without projection are equal (D1 bills rows).
- [ ] **Step 5: Commit** `perf: lists with fields read only the named fields from D1`

### Task 6: One write planner and statement builder for single writes (no behaviour change)

**Files:**
- Create: `worker/src/core/write-plan.ts`
- Modify: `worker/src/core/entries.ts` (`createEntry`, `updateEntry`, `publishEntry`, `unpublishEntry`, `putSingle`, `restoreRevision` and `saveRow` go through it), `worker/src/core/revisions.ts` (export `pruneStatement`; `revisionStatements(…, opts?: { prune?: boolean })`)
- Test: `worker/test/entries.test.ts`, `worker/test/round-trips.test.ts`, existing suites unchanged

**Interfaces:**
- Produces (`write-plan.ts`):
  - `type WriteOp = { op: "create"; input: EntryInput; id: string } | { op: "edit"; patch: EntryPatch; status?: Status } | { op: "publish"; publishedAt?: string; unpublishAt?: string | null } | { op: "unpublish" } | { op: "put"; data: unknown; status?: Status }` (`edit` with `status` is the batch's combined item; PATCH passes none).
  - `startWrite(ctx: Ctx, c: Collection, row: EntryRow | null, op: WriteOp): PlanStart` — the row-dependent role checks (ledger 2; throws `forbidden`), parsing, validation, merge, `persistable`, windows; no D1 call.
  - `interface PlanStart { refs: ValidateResult["refs"] | undefined; store: { data: Record<string, unknown>; selfId: string } | null; finish(checked: { lookups: RefLookups; unique: D1Result[] }): PlannedWrite | FemtoError }` — `finish` returns exactly the error the single write throws today (same message, issues, hint and order), or the save.
  - `interface PlannedWrite { id: string; row: EntryRow | null; change: Change; refs: ValidateResult["refs"]; checked: RefLookups | null }` (`checked` null for unpublish: no unique guard).
  - `writeStatements(ctx: Ctx, c: Collection, w: PlannedWrite, opts?: { prune?: boolean; assert?: boolean }): { statements: D1PreparedStatement[]; write: number }` — create: guarded INSERT; update: revision INSERT (when the content changes) + guarded UPDATE (today's SQL); then `formerSlugStatements`; `write` is the index of the INSERT/UPDATE; `assert: true` inserts the ledger 12 assertion right after it (used from Task 7).
- Consumes: `checkBatch`, `refIssues`, `throwUniqueIssues` logic (moved or reused, not copied).

- [ ] **Step 1: Write the failing test** in `entries.test.ts` `describe("write planner")`: `startWrite` + `finish` for a PATCH input with a bad type, a missing ref and a duplicate unique value returns the `FemtoError`s `updateEntry` throws for the same inputs (compare code, message, issues, hint); for a valid input it returns a `PlannedWrite` whose `change` equals what `updateEntry` saves; `edit` with `status: "published"` on a draft whose merged data lacks a required field returns the publish error, and with `status: "draft"` does not.
- [ ] **Step 2: Run** `npx vitest run worker/test/entries.test.ts` — Expected: FAIL (no module).
- [ ] **Step 3: Implement** the module and move the single writes onto it; the combined `edit` + status follows the spec's Controller's call (merged data validated once against the resulting status, then the status rules: publish time default, window and passed-`unpublishAt` checks, review flag cleared by the UPDATE's CASE, dates kept on unpublish). The single routes keep their answers, checks before the target, and `updatedAt` rewrite on a no-change PATCH.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS with no other test changed (round trips, rows written, revisions, warnings, messages identical).
- [ ] **Step 5: Commit** `refactor: single writes go through one write planner and statement builder`

### Task 7: `POST /api/<collection>/batch`

**Files:**
- Create: `worker/src/core/batch.ts`, `worker/test/batch.test.ts`
- Modify: `worker/src/core/errors.ts` (`FemtoError.items`, `ItemError`), `worker/src/http/errors.ts` (`errorBody` copies `items`), `worker/src/http/routes.ts` (`api.post("/:c/batch")`, registered before the other `/:c` routes)
- Test: `worker/test/round-trips.test.ts`, `worker/test/query-plans.test.ts`

**Interfaces:**
- Consumes: `startWrite`, `writeStatements`, `sameContent`, `pruneStatement` (Task 6); `lookupStatements`, `readLookups`, `draftRefWarnings`, `refIssues`.
- Produces (`batch.ts`):
  - `MAX_BATCH_ITEMS = 100`, `MAX_BATCH_BYTES = 10 * 1024 * 1024`.
  - `interface BatchItem { id?: string; slug?: string | null; create?: boolean; data?: unknown; status?: Status; publishedAt?: string; unpublishAt?: string | null }`.
  - `parseBatchBody(text: string): { items: unknown[] }` — `bad_request` for invalid JSON, a non-object body, `items` not an array, 0 or more than 100 items; per-item shape checks happen in `saveEntries`.
  - `batchReads(db: D1Database, collection: string, items: unknown[]): D1PreparedStatement[]` — round trip 1 after the key: `collectionStatement`, live targets by id (`e.id IN (SELECT value FROM json_each(?))`), targets by slug **trash included**, former slugs of the named slugs.
  - `saveEntries(ctx: Ctx, collection: string, items: unknown[], reads: D1Result[]): Promise<BatchResult>` with `BatchResult = { items: { id: string; slug: string | null; result: "created" | "updated" | "unchanged"; status: Status }[]; warnings: string[] }`.
- Produces (`errors.ts`): `interface ItemError { index: number; code: ErrorCode; message: string; issues?: Issue[]; hint?: string }`; `FemtoError` options and field `items?: ItemError[]`.

- [ ] **Step 1: Write the failing tests** in `batch.test.ts` (HTTP via `app.request`; keys for admin, editor and contributor; a `products` collection with `title` required, `code` unique text, `price` number, `body` markdown, `maker` reference):
  - `creates and updates in one call`: `result` per item in request order; stored data and slugs; `createdBy` the caller.
  - `slug without create is not_found`: 422 `validation_failed`, message `1 of 2 items cannot be saved, so nothing was saved`, hint `Fix the items listed in error.items (index counts from 0) and send the whole batch again.`, `error.items[0]` `{ index, code: "not_found", hint }` with the spec's hint; a former slug's hint also names the entry's id; nothing written.
  - `create upserts by slug`: absent → created; present → updated; only a former slug → created and holds it; held by a trashed entry → item `conflict` with today's trash hint.
  - `create with id is refused`, `create must be a boolean` (`"yes"` → item `validation_failed` on `items[i].create`; `false` = absent).
  - `resending the same batch changes nothing`: every item `unchanged` (create items included), no new revision, `updatedAt` kept, `rowsDb` rows written 0 for the write batch (no write batch sent).
  - `merge equals PATCH` (parity, twin entries): same data, revisions and errors through PATCH vs batch; create vs POST; `status: "published"` vs `publish_entry`; `status: "draft"` vs `unpublish_entry`.
  - `data and status in one item`: ends in the state of PATCH then publish (data, status, dates, review flag cleared) with **one** revision; a missing required field fails a combined publish item but not a combined draft item; combined `"draft"` on a published entry equals PATCH then unpublish with one revision; errors in PATCH order then publish checks.
  - `one invalid item saves nothing`: entries, revisions, former slugs and `MAX(updated_at)` unchanged; `error.items[0].index` right; every `issues` path starts with `items[<i>]`; status 422.
  - `permissions per item`: a contributor saves own drafts; another's draft, a published entry, or `status: "published"` refuses the whole batch with `forbidden` in `items`; a reader key gets 403 `forbidden` and the public 401 before the collection is named (an unknown collection gives the same).
  - `unique values`: duplicate inside the batch flags both items (`already used by another item of this batch (items[4])`); a value another entry holds is flagged with today's message; a swap between two entries is refused with the two-batch hint; Review Focus 5 `two items that end with the same slug are both refused`.
  - `the same entry twice` (by id, by slug, by both: `The batch names this entry more than once (items[2], items[7])`, hint `Put the changes into one item.`), `neither id nor slug`, `unknown item property` (`items[3].stauts`), `0 and 101 items` (hint), `single collection refused`, `body over 10 MB` (Content-Length and an actual body), Review Focus 4 `malformed items are item errors, not 500s`.
  - `publish and schedule through status`: required fields enforced; a future `publishedAt` hidden from the public until then; a passed `unpublishAt` refused; review flag cleared; `"draft"` unpublishes keeping dates.
  - `references`: a missing reference is an item issue; a draft reference warns `items[1] (p-2001): data.maker points at …`; a reference to an entry the same batch publishes does not warn; `warnings` is `[]` when none.
  - `round-trips.test.ts` `a batch of 100 makes 3 round trips` (and 2 when every item is unchanged); `query-plans.test.ts` `the batch's unique check uses entries_unique_<f>` (EXPLAIN of ledger 13's statement).
- [ ] **Step 2: Run** `npx vitest run worker/test/batch.test.ts` — Expected: FAIL (404).
- [ ] **Step 3: Implement** the route (ledger 3) and `saveEntries`: shape checks, the same-entry and in-batch slug/unique checks (ledgers 2, 13), `startWrite` per item, one check batch (`lookupStatements` for all refs + one unique statement per unique field), `finish` per item with that item's slice of the results, the all-or-nothing error (ledger 16), then one write batch: per item `writeStatements(…, { prune: false, assert: true })` in item order, then one `pruneStatement` for all updated ids. The answer is built from what was written (no read after the write); warnings per ledger 15.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: POST /api/<collection>/batch saves up to 100 entries, all or nothing`

### Task 8: The batch under races and a busy database

**Files:**
- Modify: `worker/src/core/batch.ts` (write-batch error mapping, 503 hint)
- Test: `worker/test/batch.test.ts`, `worker/test/d1.test.ts`, `worker/test/webhook.test.ts`

**Interfaces:**
- Consumes: `holdWrite` (`worker/test/fixtures/held-db.ts`), `guardedDb` (`d1.ts`).
- Produces: `BATCH_RESEND_HINT = "The batch may have been saved. Sending the same batch again is safe: each item names its entry by id or slug, and items already saved come back unchanged."` (appended to the `unavailable` hint of the write batch).

- [ ] **Step 1: Write the failing tests:**
  - `batch.test.ts` `a change between check and write saves nothing`: with `holdWrite` on the write batch, (a) a concurrent PATCH of item 99's entry, (b) a concurrent create taking a `create` item's slug, (c) a concurrent write taking a unique value: each answers 409 `conflict` with the ledger 12 message and hint; in (a) `error.items` names index 99; none of the 100 items is written (entries, revisions, former slugs, `MAX(updated_at)`).
  - `d1.test.ts` `batch 503 retrySafe`: a transient error in the check batch → 503 `retrySafe: true`; in the write batch → `retrySafe: false` and the hint ends with `BATCH_RESEND_HINT`.
  - `webhook.test.ts` `the webhook sees one change`: a tick after a 100-item batch sends one POST.
- [ ] **Step 2: Run** `npx vitest run worker/test/batch.test.ts worker/test/d1.test.ts worker/test/webhook.test.ts` — Expected: FAIL in the 409 mapping and the hint.
- [ ] **Step 3: Implement** ledger 12 and the hint; the follow-up read after a failed write batch is one statement by id.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: a batch whose entries change while it is saved writes nothing and answers 409`

### Task 9: MCP: `save_entries`, `list_entries` paging, no HTML anywhere

**Files:**
- Modify: `worker/src/mcp/server.ts` (`registerEntryTools`, `instructions`), `worker/test/fixtures/mcp-instructions.ts`
- Test: `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: `saveEntries`, `batchReads` (Task 7), `listParamsFrom`, `readCollectionEntries` (Task 4).

- [ ] **Step 1: Write the failing tests** in `mcp.test.ts`: `list_entries accepts limit 1000 and returns nextOffset` (over a 1,500-entry collection with `fields`); `MCP never returns html` (`list_entries`, `get_entry`, `create_entry`, `update_entry`, `publish_entry`, `save_entries`: source in `data`, no `html`; `list_entries`'s input schema has no `html`); `save_entries creates only with create` (a slug without `create` → `isError` with `error.items[0].code === "not_found"`; with `create: true` → `result: "created"`); `save_entries carries destructiveHint`; `save_entries refuses an unknown item property` (`items[0].stauts`); `a contributor's save_entries schema has no status, and a status sent anyway is forbidden`; the tool descriptions and the instructions line equal the spec's MCP texts.
- [ ] **Step 2: Run** `npx vitest run worker/test/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** with the spec's exact texts ("Docs and tool wording" → MCP, and the `save_entries` description under item 4); `limit` schema `z.number().int()` with the spec's description (the core lowers it); the bulk-change line goes into the workflow block for every role; item schema per ledger 18. Update `mcp-instructions.ts` to match.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: MCP save_entries; list_entries pages up to 1000 with nextOffset; MCP returns no HTML`

### Task 10: CLI: `entries batch`, resent 503s, `More:` line

**Files:**
- Modify: `cli/src/commands/content.ts` (`entriesBatch`, registration, `entries list --limit` help, `humanEntries`), `cli/src/client.ts` (`ApiError.items/details/extra`, `RequestOptions.resend503`), `cli/src/output.ts` (`printError` prints `details`, merges `extra`), `cli/src/commands/guide.ts` (bulk-change sentence appended to an existing line)
- Test: `cli/test/commands.test.ts`, `cli/test/client.test.ts`, `cli/test/output.test.ts`, `cli/test/guide.test.ts`

**Interfaces:**
- Produces: `entriesBatch(client: FemtoClient, collection: string, opts: { file: string }, io?: { log(line: string): void; readStdin?(): Promise<string> }): Promise<{ items: unknown[]; warnings: string[] }>`; `RequestOptions.resend503?: boolean` (a 503 is sent again up to 3 times whatever `retrySafe` says); ledger 17 fields on `ApiError`.

- [ ] **Step 1: Write the failing tests:**
  - `commands.test.ts` `entries batch splits a file into batches of 100`: a 250-item file → 3 requests of 100, 100, 50 to `POST /api/<c>/batch`, lines `Saved items 1–100 (batch 1 of 3): 0 created, 98 updated, 2 unchanged` …, and a total; a 422 on the second → no third request, file-numbered item lines (`item 103 (p-0103): …`), `Saved: items 1–100 (batches 1–1 of 3). Not saved: items 101–250. Fix the file and run the same command again: items already saved come back unchanged.`, exit 1; `--json` error has `saved: { items: 100, batches: 1 }` and 0-based file indexes; `-` reads stdin; a file that is not a JSON array is an error before any request; `--json` success prints `{ items, warnings }` for the whole file.
  - `commands.test.ts` `entries list prints More with nextOffset`: human output ends with `More: --offset 1000` when `hasMore`; nothing when not.
  - `client.test.ts` `entries batch resends a 503 even when retrySafe is false` (3 resends, then the error) and `other writes do not`.
  - `guide.test.ts`: the guide contains the bulk-change sentence and still fits 60 lines.
- [ ] **Step 2: Run** `npm run build && npx vitest run cli/test/commands.test.ts cli/test/client.test.ts cli/test/guide.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Batches go one at a time. `--limit` help: `Number of entries you would like (default 10, max 1000; the server may return fewer)`; `entries batch` description includes "each batch of 100 is all or nothing; the file as a whole is not". Guide sentence: `To change many entries: entries list --json (follow nextOffset), compute the new values once, then entries batch <collection> --file items.json.`
- [ ] **Step 4: Run** `npm run build && npx vitest run cli/test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: femtocms entries batch sends a file in batches of 100 and stops at the first that fails`

### Task 11: `upgrade` and `deploy` print the "Action needed" notes

**Files:**
- Create: `cli/assets/upgrade-notes.json`, `cli/src/deploy/upgrade-notes.ts`, `cli/test/upgrade-notes.test.ts`
- Modify: `cli/src/commands/deploy.ts` (`runUpgrade`, `provision`, `Provisioned`), `cli/src/commands/deploy-local.ts` (`runDeploy` prints after the summary), `CHANGELOG.md` (`## Unreleased` with the spec's five `### Action needed` bullets, word for word)
- Test: `cli/test/deploy.test.ts`

**Interfaces:**
- Produces (`upgrade-notes.ts`): `interface UpgradeNote { version: string; text: string; render: boolean; php: boolean }`; `NOTES_FROM = "0.18.0"`; `NOTES: UpgradeNote[]` (from the JSON); `notesBetween(from: string | null, to: string, notes = NOTES): { notes: UpgradeNote[]; unknownFrom: boolean; olderThanNotes: boolean }` (`from ≥ to` → none; unparsable `from` → all with `unknownFrom`); `actionNeededLines(from: string | null, to: string, notes = NOTES): string[]` (the spec's "What is printed" block, render/php/older/could-not-read lines; `[]` when nothing); `productionVersion(url: string, fetchImpl: typeof fetch): Promise<string | null>` (never throws; `x.y.z` only).
- Produces: `runUpgrade(...)` returns `{ url, from: string | null, to: string, actionNeeded: UpgradeNote[] }`; `Provisioned.previousVersion: string | null`.

- [ ] **Step 1: Write the failing tests:**
  - `upgrade-notes.test.ts` `upgrade notes match the CHANGELOG`: parse CHANGELOG.md; for every `## x.y.z` heading at or above `NOTES_FROM` and for `## Unreleased` (ledger 4), the `### Action needed` bullets (lines starting `- ` up to the first non-bullet line) equal that version's notes' texts in order; 0.18.0 has five; `render` true exactly when the text contains `` `femtocms/render` ``, `php` exactly when it contains `femtocms php`; versions valid and sorted; `format: 1`, `from: "0.18.0"`.
  - `notes between two versions`: 0.17.1 → 0.19.0 gives 0.18.0's and 0.19.0's notes; 0.18.0 → 0.19.0 only 0.19.0's; 0.15.0 → 0.19.0 both plus the before-0.18.0 line; 0.19.0 → 0.19.0 none; `null` and `"0.19"` give all with the could-not-read line; `a php note adds the PHP hosting line` (a synthetic note list with `php: true` passed to `actionNeededLines`: the spec's PHP line follows the render line); the before-0.18.0 line comes last.
  - `deploy.test.ts` `upgrade prints action needed after Updated`: a fake `/api` answering `{ version: "0.17.1" }` (read before migrations: assert call order) prints `Action needed (production ran 0.17.1, now <VERSION>):`, the note lines with `[femtocms/render]` on render notes, and the render line; `--json` returns `from`, `to`, `actionNeeded`; an `/api` that fails still upgrades and prints every note under the could-not-read line. Use `to` = the package `VERSION`; where the test needs 0.19.0 notes printed, it stubs nothing and asserts by the notes file's own versions above `from`.
  - `deploy.test.ts` `deploy prints notes only when production answered a version`: a saved profile whose `/api` answers 0.18.0 prints the later notes; a first deploy, or a profile whose `/api` fails, prints no notes and no could-not-read line.
- [ ] **Step 2: Run** `npm run build && npx vitest run cli/test/upgrade-notes.test.ts cli/test/deploy.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** The JSON holds 0.18.0's five bullets and 0.19.0's five (spec "Docs and CHANGELOG"), word for word. `runUpgrade` reads the version before `checkProduction`, prints after `Updated:`. Reading and printing are wrapped so nothing can throw (the rule of `reportImageFieldIssues`).
- [ ] **Step 4: Run** `npm run build && npx vitest run cli/test` — Expected: PASS; `npm pack --dry-run 2>&1 | grep upgrade-notes` lists `cli/assets/upgrade-notes.json`.
- [ ] **Step 5: Commit** `feat: upgrade and deploy print the action-needed notes of the releases they cross`

### Task 12: Reference, README and CHANGELOG

**Files:**
- Modify: `docs/reference.md`, `README.md`, `CHANGELOG.md`

**Interfaces:**
- Consumes: the behaviour of Tasks 1–11; the spec's "Docs and tool wording" and "Docs and CHANGELOG" texts.

- [ ] **Step 1: Write** the reference changes in the places the spec's "Docs and CHANGELOG" lists: "Reading a whole collection" with the spec's `loadAll`, the browser example "the latest 20 news, with their bodies" with the spec's `latest` (the sentence "Markdown fields come back twice" goes); the HTTP list parameters, answer shape and "may hold fewer" paragraph, the on/off rule, unknown parameters, `html=1` on the single GET, `POST /api/:collection/batch` in the Entries line with body, answer and error (`422`, ledger 1); a new "Saving many entries at once" subsection under "Entries, drafts and publishing" with the spec's Writing bullets; the MCP table (`save_entries` under Entries, all roles, destructive hint); the CLI table (`entries batch`, `entries list --limit`); "Upgrade": the notes, `upgrade --json`, `deploy`, and what to do about `femtocms/render` and PHP hosting.
- [ ] **Step 2: Write** README (`entries batch` in the commands table; one sentence that `upgrade` prints what else to change) and the CHANGELOG `## Unreleased` `### Added` and `### Changed` bullets of the spec (the default-list CPU number is left as `<measured>` for the controller).
- [ ] **Step 3: Check** `grep -n "max 100\|come back twice\|1-100" docs/reference.md README.md` — Expected: only the media list, embeds' `data-limit` and the batch's 1–100 remain; every spec wording bullet is present (`grep -c` for three of them).
- [ ] **Step 4: Run the gate** `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: PASS.
- [ ] **Step 5: Commit** `docs: 0.19.0 reference, README and CHANGELOG (budgeted lists, html=1, batch writes, upgrade notes)`

---

## Acceptance on real Cloudflare (controller, not an implementer task)

Run by the controller after the final review, exactly as the spec's "Acceptance on real Cloudflare (controller, after the final review)" lists it: a throwaway `femtocms-accept019-<suffix>` site from the branch build (`npm pack`), deployed first with `npx femtocms@0.15.0 deploy`; `femtocms-site` and `daiwa-cms` untouched. Record the date, D1 region and client location; CPU from `wrangler tail` (`cpuTime`), p50/p90 over at least 20 requests.

1. Seed ~3,600 entries with `d1 execute --remote` (2,630 products of ~2.2 KB with unique `code` and a `maker` reference; 400 news with ~1 KB and 400 with ~5 KB Markdown bodies).
2. `upgrade` with the branch build: the `Action needed (production ran 0.15.0, now 0.19.0)` block lists 0.18.0's and 0.19.0's notes, the render line and the before-0.18.0 line, no php line; `--json` (second run prints nothing) has `from`, `to`, `actionNeeded`. Record the migration's rows written.
3. **Set the budget:** on a throwaway build with `PAGE_BUDGET` out of reach (no switch ships), measure public reads with a changing `_=<n>`: `fields=title,code,price` at 100/300/1,000; full products at 10/50/100/300; `html=1` on 1 KB and 5 KB news at 10/25/50/100; `expand=maker` at 10/50/100; cold and warm. Record p50/p90 CPU, wall time, bytes uncompressed and on the wire (`Accept-Encoding: gzip, br`, `Content-Encoding`), rows read. Fit `ENTRY_COST`, `HTML_WEIGHT`, `EXPAND_COST`, `PAGE_BUDGET` so a warm page at the budget stays at ~8 ms p90 or less, commit them in `worker/src/core/budget.ts` with this run's date, deploy the real build, rerun at `limit=1000`, and report items per page per case and any p90 above 10 ms to the owner.
4. Reads with the real build: `fields=title,code,price&limit=1000` following `nextOffset` vs `limit=100` × 27 (requests, wall time, bytes, rows read; expected 3 requests, ~870 KB, ~5,600 rows); a default 1 KB-news list at `limit=100` against 0.18.0's 12/25 ms (this number goes into the CHANGELOG); `?total=yes` and `?order=x` give 400, `?_=1` does not.
5. Writes: 100 sequential `PATCH`es vs one 100-item batch (wall time, rows read/written, CPU, errors); all 2,630 prices +3 % via `entries batch --file` (27 requests; every price checked; revisions +2,630); the same file again (all `unchanged`, ~0 rows written); 3 `create: true` products created; 3 other slugs without `create` → `not_found`, nothing saved.
6. All or nothing on real D1: invalid item 57 writes nothing; a guard failing at item 99 (a parallel single write in a loop until it lands) writes nothing and answers 409; a batch renaming an entry to another entry's slug answers 422 with that item's `conflict` (found before writing, ledger 13), and the same slug taken by a parallel write between check and write answers 409; both write nothing (count revisions, `MAX(updated_at)`).
7. Load: 4 `entries batch` runs in parallel on disjoint products; record 503s and whether the CLI's resend finished them; no lost or doubled writes.
8. Size: a 100-item create batch near 10 MB succeeds or fails with a clear, recorded error (settles whether the cap must be lower).
9. Pages: a served page and an `embed.js` page with `data-limit="20"` over 5 KB news show 20 items with rendered bodies; an article page renders its body.
10. Webhook: one 100-item batch → exactly one POST.
11. `femtocms destroy --confirm femtocms-accept019-<suffix>`; check the Worker, D1 and R2 are gone.

Then the controller writes the measured numbers into `budget.ts` and the CHANGELOG, bumps the version, renames `## Unreleased` to `## 0.19.0 (<date>)`, and asks the owner before pushing the tag.
