# femtocms 0.19.0: read a collection in few requests, write many entries in one, Markdown HTML on request, upgrade notes — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Replanned 2026-12-17 (owner decision: plan-based caps).** Tasks 1–5 are built (commits 42a84f8, 62bb885, 0b2f316, 7a87a4e, cf4d424). Tasks 1, 2 and 5 stand. Task 3's fill-up and Task 4's page budget are superseded: Tasks 6 and 7 remove them test-first. The executor resumes at Task 6. The old Tasks 6–12 are now Tasks 9–15, adjusted for plan-based caps.

**Goal:** Lists of up to the site's plan maximum (100 on Workers Free, 1,000 on Workers Paid) with `hasMore` + `nextOffset` and every page full but the last, Markdown as HTML only with `html=1`, one rule for on/off query parameters and `400` for unknown ones on the three reads, an all-or-nothing `POST /api/<collection>/batch` up to the plan's batch maximum (MCP `save_entries`, CLI `entries batch`), the CLI detecting and storing the site's Workers plan, and `upgrade`/`deploy` printing the CHANGELOG's "Action needed" notes.

**Architecture:** The Worker reads its plan from a text binding `PLAN` that only the CLI writes (`deploy`/`upgrade` detect it with `cf accounts subscriptions get`; `--plan` overrides; local `dev` binds `"paid"`); `worker/src/core/plan.ts` turns it into the list and batch maxima, which the list query, the batch route, `GET /api/me`, the MCP texts and the CLI's batch sizing all read. The list page statement is 0.18's (`LIMIT limit + 1 OFFSET offset`), with `fields` projected in SQL by `json_object`. Presentation renders Markdown only when asked; the shared renderer (`render/core.js`) asks with `html=1` and reads HTML for absent Markdown data, one request per list. Single writes are refactored onto one per-item planner and statement builder (`worker/src/core/write-plan.ts`); the batch (`worker/src/core/batch.ts`) plans every item against one read batch and one check batch, then sends one write batch whose guarded statements are each followed by an assertion that fails the whole D1 batch. The CLI ships `cli/assets/upgrade-notes.json`, checked against CHANGELOG.md by a test.

**Tech Stack:** TypeScript, Cloudflare Workers (Hono), D1 (`json_each`, `json_object`), vitest (+ `@cloudflare/vitest-plugin` for `worker/test`, happy-dom for `worker/test-dom`), linkedom, commander CLI, MCP SDK, zod, the `cf` CLI (Build Output, `accounts subscriptions get`).

**Spec:** `docs/superpowers/specs/2026-12-16-femtocms-0-19-0-read-write-design.md` (final, revised 2026-12-17: read "Revision 2026-12-17: plan-based caps" and "Item 6" first) and its appendix `docs/superpowers/specs/2026-12-16-femtocms-0-19-0-ai-misreading-check.md`. Read the whole spec; every **(owner)**, **Builder's call** and **Controller's call** binds unless the ledger below rules otherwise. The spec's "Docs and tool wording" section is exact copy: use its texts word for word, with `<list max>` and `<batch max>` replaced by the site's numbers.

## Global Constraints

- Gate before the final review: `npm run build:worker && npm run typecheck && npm test && npm run build` (about 26 "Network connection lost" lines in the test output are known noise; CLI tests need `npm run build` first).
- Code, comments, docs, messages and CHANGELOG in English. CHANGELOG entries go under a new `## Unreleased` heading above `## 0.18.1 (2026-12-16)`, with `### Action needed` first (the 0.18.0 format). The version bump, the release date and the measured numbers are the controller's. Every commit message ends with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Caps (owner): | | Workers Free | Workers Paid | — list `limit` max (entry lists): 100 / 1,000; batch write items max: 100 / 1,000. They depend only on the site's plan, never on `fields`, `html` or `expand`. Media lists keep a maximum of 100 on every plan (`MAX_MEDIA_LIMIT` in `media.ts`). The batch body cap is 10 MB on every plan.
- Plan setting (owner): a Worker text binding `PLAN`; exactly `"paid"` is Paid, anything else or missing is Free. Only the CLI writes it (`deploy`, `upgrade`; `--plan free|paid` overrides and skips detection; `upgrade` detects again every time). HTTP and MCP read it (`GET /api/me`) and can never change it. Detection: Paid iff some subscription has `rate_plan.id === "workers_paid"` and `rate_plan.scope === "account"` and `state === "Paid"`; `state` alone decides nothing (`teams_free` shows `"Paid"`); a zone-scoped `free` is ignored; a failed or unreadable detection is Free with the hint `If this account is on Workers Paid, run the command again with --plan paid.` Local `dev` binds `"paid"` (`dev --plan free` for Free caps).
- `limit` (owner): 1 to the site's list max; default 10; a larger value is lowered to the max; below 1 is raised to 1; a non-integer is `400`. The response's `limit` is the limit used.
- Paging (owner): every page holds exactly `limit` items except the last. The answer always carries `hasMore`; when `hasMore` is true it carries `nextOffset` (= `offset + items.length`); no `nextOffset` when `hasMore` is false. No page budget anywhere, the server's own rendering included.
- Markdown (owner): default = source only in `data.<field>`, no `html` key. `html=1` = HTML only in `html.<field>`, `data.<field>` left out; `html` is `{}` when no Markdown field is shown. Same for the single-entry GET (with or without `preview`). MCP never returns HTML and has no option. Write answers (POST, PATCH, PUT, publish, unpublish, review, restore) carry no `html`. The CLI has no HTML option. Markdown inside a `list` field stays source in both modes.
- On/off (owner): "`1` and `true` mean on. `0` and `false` mean off. Leaving the parameter out means off." Anything else, an empty value and a bare name included, is `400 bad_request`: message `Invalid <name> (received "<value>")`, hint `<name> is on or off: use <name>=1 (or true) for on, <name>=0 (or false) for off.` It applies to exactly `html`, `total` (entries and media), `force` (`DELETE /api/media/:id`), `new` (`POST /api/media`).
- Unknown query parameters (owner): `GET /api/<collection>`, `GET /api/<collection>/<id-or-slug>` and `GET /api/media` refuse a name they do not know (`400 bad_request`, `Unknown query parameter "<name>"`); names starting with `_` are ignored. Accepted: list `limit, offset, sort, filter[<field>], fields, expand, status, total, html`; entry `fields, expand, html, preview`; media `limit, offset, total, md5, size`. Other routes keep ignoring unknown names.
- Batch (owner): 1 to the site's batch max, all or nothing; 0 or more than the max is `bad_request`, message `A batch takes 1 to <max> items (received <n>)`, hint `This site takes up to <max> items per batch. Send them in batches of <max>; the CLI's entries batch does this for you.` A slug item without `create` whose slug no live entry holds is `not_found` with hint `No entry has the slug "<slug>". To create a new entry with it, add "create": true to the item.` `create` on an `id` item is `bad_request` `create cannot be used with id`, hint `To create an entry, name it by slug with "create": true.` Body cap 10 MB. `single` collections refused: `Collection "<name>" is a single collection, so batch cannot be used`, hint `For a single collection, use PUT /api/<name>.` Permissions identical to single writes. A failed batch is `422 validation_failed` (ledger 1, confirmed by the owner).
- Embeds: `embed.js` and `femtocms/render` clamp `data-limit` to 1–100, send `html=1`, and make one request per list (no fill-up).
- Upgrade notes (owner): from 0.18.0, no backfill; a production older than 0.18.0 gets `Releases before 0.18.0 list what to change only in the CHANGELOG: https://github.com/yjmtmtk/femtocms/blob/main/CHANGELOG.md`. Advice only: nothing in reading or printing the notes can fail `upgrade` or `deploy`. Plan detection is the same: it never fails a command.
- Anti-goals (spec, verbatim): "A batch that saves some items and not others, or that answers "saved" for an item that was not." "A batch that lets a role do to one entry what the single write would refuse (a contributor changing what the public sees, above all)." "A misspelt slug in a batch that creates a stray entry." "A large page that skips, repeats or reorders entries compared with pages of 100." "A page with `hasMore: true` and no items, or a `nextOffset` that does not move forward." "A page or batch above the caps of the plan the site has stored, or Paid caps on a site that has no plan setting." "A caller that must say which plan the site is on." "A public page that gets more than 100 entries from its embed." "An API answer whose `data.<field>` holds HTML for a Markdown field (an AI would save it back)." "An upgrade that fails, or stops early, because of the notes. They are advice."
- Non-goals (owner): no page budget, no plan detection inside the Worker, no keyset paging, no raised media limit, no server-side expressions, no delete/trash/restore in a batch, no batch on `single`, no HTML option for MCP, no text-length filter, nothing from the spec's Non-goals list. No new dependencies. Never commit `dist/` or `worker/src/public/embed.client.js`.
- Statements: values are bound, id/slug/value lists go in as JSON arrays (`json_each`); D1's 100 bound parameters and 100 KB per statement hold for every statement a batch sends, at 1,000 items too.
- Test-first removals: where a task removes behaviour (the budget, the fill-up), it first writes the test that pins the new behaviour and sees it fail against the current code, then deletes the old code and the tests that pinned it.

## Review Focus

1. **Batch bodies of the wrong shape:** `items` not an array, an item that is not an object, `data` that is an array/string/number. Expected: `bad_request` for the body and per-item `validation_failed` (the single write's `data` error) inside `error.items`, never a 500 and nothing written. Task 10 test `malformed items are item errors, not 500s`.
2. **Two items ending with the same slug through different routes** (one names entry A by slug `x`, another renames entry B to `x`; or a `create` item and a rename). Expected: both items get the in-batch unique issue on `slug`, nothing is written. Task 10 test `two items that end with the same slug are both refused`.
3. **`upgrade` of a site deployed before 0.19.0 whose cf login cannot read subscriptions.** Expected: the plan line says Free with the reason and the `--plan paid` hint, the Worker is deployed with `PLAN` `"free"`, and the upgrade completes (migrations, Worker, notes). Task 8 test `a failed detection deploys free and the upgrade completes`.
4. **`webhook` set or clear on a Paid site.** It writes the Build Output again (`applySchedule`); expected: that Build Output carries `PLAN` `"paid"` from the profile, never drops it or writes `"free"`. Task 8 test `the webhook keeps PLAN`.
5. **A file of 1,000 items whose JSON passes 10 MB, sent to a Paid site.** Expected: `entries batch` sends it as several batches each under 10 MB and never gets a `payload_too_large`; the per-batch lines and the failure report still number items by their place in the file. Task 13 test `items that pass 10 MB together go in more batches`.

## Decisions the spec left to the builder (ledger)

Each ruling binds the tasks; the controller relays the ones marked **(attention)** to the owner. Numbers are stable: superseded rulings keep their number.

1. **(attention, confirmed by the owner 2026-12-17) The failed batch answers `422`, not `400`.** Every `validation_failed` in femtocms is 422 (`STATUS` in `worker/src/core/errors.ts`), and a code whose status depends on the route would break the one-code-one-status rule clients rely on. The answer is `422` with code `validation_failed` whatever the item codes are; docs say `422`.
2. **(attention) Item check order.** A single write checks the role before the target only where the role needs no row (`assertStaff`, `assertCanCreate`, `assertCanPublish` on publish/unpublish). Per item the batch runs: shape errors (`create` with `id`, unknown properties, neither id nor slug) → a create item's `assertCanCreate(status)` → target (`not_found`, trash `conflict`) → `assertCanEdit` on the row → `assertCanPublish` when the status changes → PATCH order (slug and dates, the patch's types and refs, merged data, unique values) → publish checks. This is what "permission, then target" can mean when the edit permission needs the row.
3. **(attention) Body errors wait for the key.** The read batch needs the parsed body, so the route checks `Content-Length` (> 10 MB → `payload_too_large`) before reading, reads and parses; a parse/shape error of the body (the item count against the site's batch max included) is held, round trip 1 runs with only the key and the collection, and the held error is thrown after `assertStaff`, the unknown-collection and the `single` checks. A 413 may therefore reach a caller without a key; nothing else does.
4. **(attention) `upgrade-notes.json` is kept by hand** and the test maps the `## Unreleased` section to the one note version that has no `## <version>` heading (at most one such version, above every released heading). At release the controller renames the heading; the test keeps passing.
5. Superseded 2026-12-17 (cost SQL of the page budget; removed in Task 6).
6. Superseded 2026-12-17 (budget constants; `budget.ts` is deleted in Task 6).
7. **Page statement (revised 2026-12-17):** `SELECT <entry columns>, <data or the projection> AS fdata FROM entries WHERE … ORDER BY … LIMIT <limit + 1> OFFSET <offset>` (Task 5's `fdata` alias stays, so ORDER BY and WHERE keep reading the stored column; the draft/pending unary `+` stays). No window, no cost column, no by-id read.
8. **Markdown rendering moves out of the write path.** `presentIds` (lookups.ts) no longer renders Markdown or collects its link media (writes answer no HTML); `presentEntries` renders only with `html: true`. A Markdown field whose stored value is not a string has no HTML and stays in `data` with `html=1`. (Built in Task 2.)
9. **Renderer reads HTML for absent data.** In `core.js`, `lookup` returns `{ html }` (value undefined) when the last name is absent from a trusted entry's `data` but present as a string in its `html`; `data-if` counts it as present; filter and href placeholders do not see it. `requestSearch` adds `html=1` last (after `expand`) for lists and entries. (Built in Tasks 2–3; stays.)
10. **Built-in list Markdown:** a Markdown field named in `data-fields` becomes `div.fcms-body.fcms-field-<name>` filled with the HTML; in a linked row it is appended to the `<li>` after the `<a>`. List items are trusted as they are (no untrusted copy). (Built in Task 3; stays.)
11. Superseded 2026-12-17 (the fill-up `loadList`; removed in Task 7).
12. **Guard mechanism:** every guarded INSERT/UPDATE in the batch's write batch is followed by `SELECT json(CASE WHEN changes() = 1 THEN '0' ELSE 'x' END)`; a malformed-JSON error (`/malformed JSON/i`) or `UNIQUE constraint failed` from the write batch is a `409 conflict` (`An entry changed while the batch was being saved, so nothing was saved`, hint `Read the entries again and send the batch again.`). The Worker then reads the target rows once by id to list changed items in `error.items` (code `conflict`) when it can.
13. **Unique values in a batch:** one check statement per unique field for all items' values: `SELECT e.id, e.slug, e.deleted_at, json_extract(e.data, '$.<f>') AS v FROM entries e WHERE e.collection_id = ? AND json_extract(e.data, '$.<f>') IN (SELECT value FROM json_each(?))`; a holder whose id is the item's own entry does not count. Slugs and unique values are compared on each item's **resulting** value (Review Focus 2). The by-slug read of round trip 1 covers every slug an item names **or sets** (a rename too), so a slug another entry holds is an item error before anything is written (item code `conflict`, today's slug texts) and the database's UNIQUE constraint only ever fires in a race.
14. **Unchanged items:** `sameContent(row, change)` on the planned change → `result: "unchanged"`, no statements, not in the prune list.
15. **Warnings after the batch:** a copy of the lookups in which entries the batch publishes or unpublishes carry their new status and dates; `draftRefWarnings` runs on it for every item whose result is published; each text is prefixed `items[<i>] (<slug or id>): `.
16. **`FemtoError` gains `items?: ItemError[]`** (`{ index: number; code: ErrorCode; message: string; issues?: Issue[]; hint?: string }`, `index` 0-based in the request) and `errorBody` copies it. The flattened `issues` prefix each path with `items[<i>].`, and an item error without issues contributes one issue `{ path: "items[<i>]", message: <its hint or message> }`.
17. **CLI batch failure:** `ApiError` gains `items?` (as above), `details?: string[]` (human lines printed after the issues, before the hint) and `extra?: Record<string, unknown>` (merged into the `--json` error). `entries batch` prints `  item <n> (<id or slug>): <message>` per failing item (1-based place in the file) with its issues indented under it, then the spec's `Saved: …` line; `--json` carries `items` with 0-based file indexes and `saved: { items, batches }`.
18. **MCP `save_entries` items** are `z.looseObject` with the known properties typed, so the core (not the schema validator) refuses unknown properties with `items[<i>].<name>`; `status` is listed only for roles that may publish, and a contributor's `status` still reaches the core and is refused there.
19. **`deploy --json` is unchanged;** its notes and its plan line go through `log` (stderr with `--json`). `Provisioned` gains `previousVersion: string | null`, read from `<saved profile url>/api` before migrating, and `plan: Plan`.
20. **(attention) Where the Worker reads its plan.** `worker/src/core/plan.ts` reads `env.PLAN` per request (no D1 read). `worker/wrangler.jsonc` gets no `PLAN`, so the worker test suite runs as a site without the setting (Free); tests that need Paid build their env with `paidEnv()` from `worker/test/fixtures/plan.ts` (`{ ...env, PLAN: "paid" }`), through `app.request(url, init, paidEnv())` or `createCtx(paidEnv(), …)`.
21. **`buildListQuery` takes the list max as a required argument** (no default), so no caller can forget the plan; `listEntryRecords` passes `limitsOf(ctx.env).list`. The server's own rendering, feeds and MCP go through `listEntryRecords` and so get the same max (the embed clamp of 100 and `FEED_SIZE` 20 are below both).
22. **(attention) `GET /api/me`** answers `{ user, plan, limits: { list, batch } }` for any key; the public `GET /api` does not carry the plan (the account's billing plan is not shown to anonymous visitors; a public reader sees its page size in `limit`).
23. **Plan detection in the CLI:** `cf accounts subscriptions get --per-page 50` through the account-bound runner (check the exact arguments with `cf accounts subscriptions get --help`; the controller verified the command and the field names on a real account). The answer is read with `extractJson`; the subscription list is the parsed value when it is an array, else its `result` array. A cf exit code other than 0, output without such a list, or a list without a matching item: Free (the first two carry a `reason`: the first line of cf's error, or `unreadable answer`). The plan is not remembered between runs for detection; the profile's `site.plan` is written by `deploy`/`upgrade` and read only by `webhook` (`applySchedule`), `"free"` when absent.
24. **MCP texts write plain numbers** (`100`, `1000`), as the 0.18 tool texts do; the reference and the CLI's human lines write `1,000`.
25. **CLI batch sizing:** `entries batch` reads `GET /api/me` once before the first batch and takes `limits.batch` when it is a positive integer, else 100 (an older Worker). It closes a batch when it holds that many items, or when adding the next item would take `JSON.stringify({ items })` over `MAX_BATCH_BYTES` (UTF-8 bytes, imported from `worker/src/core/batch.ts`); an item over the cap alone is sent alone.

---

### Task 1: One rule for on/off query parameters; reads refuse unknown names (done, 42a84f8)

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

### Task 2: Markdown HTML only with `html=1` (server side) (done, 62bb885)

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

### Task 3: The shared renderer sends `html=1`, reads HTML for absent data (done, 0b2f316; fill-up superseded)

Built: `requestSearch` adds `html=1` last; `lookup` reads HTML for a Markdown field absent from `data` (ledger 9); the built-in list shows Markdown as HTML, after the link in a linked row (ledger 10); every `spec/render/*.json` fixture carries `html=1` and the new answer shape. These stay.

Superseded (removed by Task 7): `loadList` and `MAX_FOLLOW_UPS` in `core.js`, the `offset` argument of `Loader`, `requestKey` and `restLoader` added for it, `renderDocument`'s and `embed.js`'s use of `loadList`, and the fill tests (`a short page is filled up to data-limit`, `filling stops after 10 follow-ups`, `filling stops on an empty page`, `load more continues after a filled page`, `the server fills a short page`).

### Task 4: Lists of up to 1,000 with `nextOffset` (done, 7a87a4e; page budget superseded)

Built and kept: `nextOffset` in `ListResult` (= `offset + items.length` when `hasMore`), MCP `list_entries` spreading it, `MAX_MEDIA_LIMIT = 100` in `media.ts`, the `http.test.ts` public-list and media-limit cases, and `list-order.test.ts` `pages that follow nextOffset equal pages of 100` (default order, `-publishedAt`, and `price,-title` with a third of the prices absent).

Superseded (removed by Task 6): `worker/src/core/budget.ts`, `worker/test/budget.test.ts`, the share-form page statement (`cost`, `CASE WHEN … THEN data END`), `ListQuery.rowsSql`/`budget` and the by-id read, `runPage`'s `keep` argument, the `{ budget }` options of `buildListQuery`, `listEntryRecords` and `readCollectionEntries`, the `{ budget: false }` calls in `feed.ts` and `site/loader.ts`, and the fixed `MAX_LIMIT = 1000` (the max now comes from the plan).

### Task 5: `fields` is projected in SQL (done, cf4d424)

Done as written. Its mentions of the budget (costs counting only projected fields, the by-id read) are superseded by Task 6; the projection itself stays as a pure performance change.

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

### Task 6: The site's plan sets the list maximum; the page budget goes

**Files:**
- Create: `worker/src/core/plan.ts`, `worker/test/plan.test.ts`, `worker/test/fixtures/plan.ts`
- Delete: `worker/src/core/budget.ts`, `worker/test/budget.test.ts`
- Modify: `worker/src/env.ts` (`PLAN?: string`), `worker/src/core/query.ts` (`MAX_LIMIT` goes; `buildListQuery`, `ListQuery`, `runPage`), `worker/src/core/entries.ts` (`listEntryRecords`), `worker/src/core/present.ts` (`readCollectionEntries`), `worker/src/core/feed.ts`, `worker/src/site/loader.ts`, `worker/src/http/routes.ts` (`GET /api/me`)
- Test: `worker/test/query.test.ts`, `worker/test/query-plans.test.ts`, `worker/test/list-order.test.ts`, `worker/test/rows-read.test.ts`, `worker/test/round-trips.test.ts`, `worker/test/http.test.ts`, `worker/test/mcp.test.ts`, `worker/test/site-render.test.ts`, `worker/test/entries.test.ts`, `worker/test/present.test.ts`

**Interfaces:**
- Consumes: Task 5's projection (`projectionSql`, `fdata`, `toListRecord(row, projected)`), unchanged.
- Produces (`plan.ts`): `type Plan = "free" | "paid"`; `interface PlanLimits { list: number; batch: number }`; `PLAN_LIMITS: Record<Plan, PlanLimits>` = `{ free: { list: 100, batch: 100 }, paid: { list: 1000, batch: 1000 } }`; `planOf(env: { PLAN?: string }): Plan` (`"paid"` exactly → `"paid"`, else `"free"`); `limitsOf(env: { PLAN?: string }): PlanLimits`.
- Produces (`query.ts`): `buildListQuery(collection: Collection, params: ListParams, role: Role, now: string, maxLimit: number): ListQuery` (ledger 7, 21); `ListQuery = { sql; countSql; binds; limit; offset; projected }`; `runPage<R>(db, page, limit, count?)` (as in 0.18).
- Produces (`entries.ts`): `listEntryRecords(ctx, collection, params, pre?)`; `ListResult = { items; limit; offset; hasMore; nextOffset?; total? }` (unchanged shape).
- Produces (`present.ts`): `readCollectionEntries(ctx, collection, params, pre?)`.
- Produces (fixture): `paidEnv(): Env`.
- Produces (HTTP): `GET /api/me` → `{ user, plan: Plan, limits: PlanLimits }` (ledger 22).

- [ ] **Step 1: Write the failing tests** (they pin the new behaviour against the budget code):
  - `plan.test.ts` `the plan comes from the PLAN setting`: `planOf({ PLAN: "paid" })` is `"paid"` and `limitsOf` gives `{ list: 1000, batch: 1000 }`; `{}`, `""`, `"free"`, `"Paid"`, `"pro"` give `"free"` and `{ list: 100, batch: 100 }`. `GET /api/me reports the plan and the caps`: an editor key on the default env answers `{ user, plan: "free", limits: { list: 100, batch: 100 } }`, on `paidEnv()` `"paid"` and 1000/1000; `GET /api` has no `plan` key.
  - `http.test.ts` `every page but the last is full`: on `paidEnv()`, 2,500 entries with bodies of mixed sizes (every tenth 20 KB, the rest 1 KB), `GET /api/<c>?limit=1000` then `nextOffset`: item counts 1,000, 1,000, 500; `nextOffset` 1,000 and 2,000; the last has `hasMore: false` and no `nextOffset`. The same counts with `&html=1` and with `&expand=<a reference>`. On the default env (Free), `limit=1000` answers `limit: 100` and 25 pages of 100.
  - `http.test.ts` `public list with limit=1000` (Task 4's case): runs on `paidEnv()`; add the Free case (`limit: 100`, 100 items). `GET /api/media?limit=500` answers `limit: 100` on both.
  - `query.test.ts` `limit up to the plan's list max` (replaces `limit up to 1000 for every list`): with `maxLimit` 1000, `limit: 1000` gives `LIMIT 1001` and `limit: 1000`, `5000` gives 1000; with `maxLimit` 100, `limit: 1000` gives `LIMIT 101` and `limit: 100`; `0` gives 1; with and without `fields`, `expand`, `html` the SQL has no `cost`, no `CASE WHEN`, no `ROW_NUMBER`.
  - `mcp.test.ts` `list_entries accepts limit 1000 and returns nextOffset`: on `paidEnv()`; on the default env it answers `limit: 100`.
  - Run them: `npx vitest run worker/test/plan.test.ts worker/test/http.test.ts worker/test/query.test.ts worker/test/mcp.test.ts` — Expected: FAIL (no `plan.ts`; `/api/me` has no `limits`; heavy pages shortened by the budget; Free gives 1,000).
- [ ] **Step 2: Remove the budget and its tests.** Delete `budget.ts` and `budget.test.ts` (Task 5's pin `a page sorted by a field keeps its order when rows come by id` goes with it: no row comes by id any more; `list-order.test.ts` keeps the order pins). In `query.test.ts` drop the `ROW_NUMBER`/`run <=`/share/`rowsSql` assertions; in `query-plans.test.ts` rename the plan test `the page statement is 0.18's` and assert it for the default order, `sort=-publishedAt`, a staff draft list and a filtered list, with and without `fields`; in `rows-read.test.ts` drop the shortened-pages case, run `whole collection in pages of 1000` on `paidEnv()`, find the page statement by `FROM entries WHERE collection_id` and `LIMIT`, and keep the bound 1.1 × Σ(offset + limit + 1) with the measured numbers in a comment; in `list-order.test.ts` run on `paidEnv()` (or pass `maxLimit` 1000) and drop the "budget shortens pages" setup and wording; in `site-render.test.ts` delete `the server's own rendering has no budget`; in `entries.test.ts`, `present.test.ts` and `round-trips.test.ts` update calls to the new signatures (`a list page is one statement`, two with `total=1`, stays).
- [ ] **Step 3: Implement** `plan.ts`; `env.ts` gains `PLAN?: string` (documented: written by the CLI only; missing means Free); `buildListQuery` per ledger 7 and 21 (`clampInt(params.limit, DEFAULT_LIMIT, 1, maxLimit)`); `runPage` back to `rows.slice(0, limit)` and `hasMore: rows.length > limit`; `listEntryRecords` passes `limitsOf(ctx.env).list` and returns `nextOffset: q.offset + items.length` only when `hasMore`; drop the `{ budget }` options everywhere (`readCollectionEntries`, `feed.ts`, `coreLoader`); `GET /api/me` adds `plan` and `limits`.
- [ ] **Step 4: Run** `npx vitest run --project worker && npm run typecheck` — Expected: PASS. Then `grep -rn "budget\|keptWithin\|rowsSql\|PAGE_BUDGET\|MAX_LIMIT" worker/src worker/test` — Expected: no output.
- [ ] **Step 5: Commit** `feat: the site's Workers plan sets the list maximum (100 Free, 1000 Paid); pages are never shortened`

### Task 7: Embeds and `femtocms/render` make one request per list again

**Files:**
- Modify: `worker/src/render/core.js` (remove `loadList`, `MAX_FOLLOW_UPS`; `requestKey(req)`), `worker/src/render/core.d.ts`, `worker/src/render/document.js`, `worker/src/public/embed.browser.js`, `worker/src/render/html.ts` and `worker/src/render/lib.types.d.ts` (`Loader = (req: RenderRequest) => Promise<unknown>`), `worker/src/render/lib.ts` (`restLoader`), `worker/src/site/loader.ts` (`coreLoader`)
- Test: `worker/test-dom/embed.test.ts`, `worker/test-dom/render-core.test.ts`, `worker/test-dom/render-lib.test.ts`, `worker/test/site-render.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: the renderer API of before 0b2f316 for lists (`load(req)` once per list; the pager offset is `items.length`, then grows by each page's `items.length`), keeping Task 3's `html=1`, `lookup` and built-in Markdown. `requestSearch(req, offset?)` keeps its `offset` (the browser's "Load more" uses it).

- [ ] **Step 1: Write the failing tests:**
  - `embed.test.ts` `a list makes one request`: a fake fetch answering 3 items with `hasMore: true, nextOffset: 3` for `data-limit="5"` is called once and the list shows 3 items. `load more continues after the first page` (replaces `load more continues after a filled page`): `data-limit="5" data-pager="more"`, pages of 5: the click asks `offset=5` and appends without repeats.
  - `site-render.test.ts` `the server renders a list from one request` (replaces `the server fills a short page`): a loader that answers a short page with `hasMore: true` is called once per list element, and the pager offset (`data-femtocms-offset`) is the number of items shown.
  - Run `npx vitest run worker/test-dom worker/test/site-render.test.ts` — Expected: FAIL (the fill-up asks again).
- [ ] **Step 2: Remove the fill tests:** `a short page is filled up to data-limit`, `filling stops after 10 follow-ups`, `filling stops on an empty page` (`embed.test.ts`); the `offset` assertions of `restLoader` in `render-lib.test.ts` (it still sends `html=1`); `requestKey` cases with an offset in `render-core.test.ts`.
- [ ] **Step 3: Implement.** `renderDocument` calls `opts.load(req)` once, sets `data-femtocms-offset` to `items.length` and `data-femtocms-more` from `r.hasMore(body, items.length)`; `embed.js` `renderElement` and `more()` call `getJson(urlOf(req, offset))` once, with `state.offset += items.length` and `state.more = items.length > 0 && r.hasMore(body, state.offset)`; `coreLoader` and `restLoader` take `(req)`. Rewrite the touched `spec/render/*.json` keys only if a key changes (none should: `html=1` stays).
- [ ] **Step 4: Run** `npx vitest run worker/test-dom && npx vitest run --project worker && npm run typecheck` — Expected: PASS. `grep -rn "loadList\|MAX_FOLLOW_UPS" worker/src worker/test worker/test-dom` — Expected: no output.
- [ ] **Step 5: Commit** `feat: embeds and femtocms/render ask once per list again (pages are never short)`

### Task 8: The CLI detects the Workers plan and deploys it (`deploy`, `upgrade`, `dev`, `webhook`)

**Files:**
- Create: `cli/src/deploy/plan.ts`, `cli/test/plan.test.ts`
- Modify: `cli/src/deploy/build-output.ts` (`BuildOutputSite.plan`, env `PLAN`), `cli/src/config.ts` (`Profile.site.plan?: Plan`), `cli/src/commands/deploy.ts` (`ProvisionOpts.plan`, `provision`, `Provisioned.plan`, `runUpgrade`, `runDev`, `registerDeploy` options), `cli/src/commands/deploy-local.ts` (passes `--plan` to `provision`), `cli/src/commands/webhook.ts` (`applySchedule` with the profile's plan), `cli/src/local-runner.ts` (`RunnerConfig.plan`, binding `PLAN`), `cli/src/deploy/local-server.ts` (`runnerConfig` passes it)
- Test: `cli/test/deploy.test.ts`, `cli/test/build-output.test.ts` (or where `writeBuildOutput` is tested), the webhook command tests, the local-server tests

**Interfaces:**
- Consumes: `Plan`, `PLAN_LIMITS` from `worker/src/core/plan.ts` (Task 6).
- Produces (`plan.ts`): `parsePlanFlag(value: string): Plan` (throws `--plan must be free or paid (received "<value>")`); `isWorkersPaid(subscriptions: unknown): boolean` (Global Constraints rule); `detectPlan(run: Runner): Promise<{ plan: Plan; reason?: string }>` (ledger 23; never throws); `resolvePlan(run: Runner, flag?: Plan): Promise<{ plan: Plan; source: "flag" | "detected" | "failed"; reason?: string }>`; `planLine(r: { plan: Plan; source: "flag" | "detected" | "failed"; reason?: string }): string` — exactly the spec's item 6 lines: `Workers plan: Paid (detected): lists up to 1,000, batches up to 1,000`, `(--plan)` for the flag, Free `lists up to 100, batches up to 100`, and on failure `Workers plan: Free (could not detect it: <reason>): lists up to 100, batches up to 100. If this account is on Workers Paid, run the command again with --plan paid.`
- Produces: `BuildOutputSite.plan: Plan` (written as `PLAN: { type: "text", value: plan }`); `ProvisionOpts.plan?: Plan`; `Provisioned.plan: Plan`; `runUpgrade(opts: { …; plan?: Plan })` returns `{ url, plan }`; `RunnerConfig.plan: Plan`; `DevOpts.plan?: Plan` (default `"paid"`).

- [ ] **Step 1: Write the failing tests:**
  - `plan.test.ts` `detectPlan reads workers_paid at account scope`: a fake runner answering `[{ rate_plan: { id: "workers_paid", scope: "account" }, state: "Paid" }]` → Paid; the same inside `{ result: [...] }` → Paid; `teams_free`/`account`/`Paid`, a zone-scoped `free`/`Paid`, `workers_paid` with `state: "Cancelled"`, `workers_paid` with `scope: "zone"`, `[]` → Free without a reason; exit code 1 with stderr `Authentication error` → Free with that reason; non-JSON output → Free, reason `unreadable answer`. The runner is called with `accounts subscriptions get`. `parsePlanFlag("pro")` throws the message above. `planLine` gives the four exact lines.
  - `deploy.test.ts` `deploy and upgrade write PLAN`: with a fake cf answering Paid, `provision` writes `worker.config.json` whose `env.PLAN` is `{ type: "text", value: "paid" }`, logs the plan line before `Deploying the Worker`, and saves `site.plan: "paid"` in the profile; `--plan free` (opts `plan: "free"`) calls no `accounts subscriptions` and writes `"free"`; `runUpgrade` detects again (a saved `site.plan: "paid"` with a cf answering Free deploys `"free"`) and returns `plan`.
  - `deploy.test.ts` `a failed detection deploys free and the upgrade completes` (Review Focus 3): cf fails the subscriptions call only; `runUpgrade` logs the failure line with the hint, deploys `PLAN` `"free"`, runs migrations and logs `Updated: <url>`.
  - `deploy.test.ts` `--plan is checked before anything changes`: the `deploy` and `upgrade` commands with `--plan pro` exit with the `parsePlanFlag` message and the fake cf records no call.
  - webhook tests `the webhook keeps PLAN` (Review Focus 4): with a profile whose `site.plan` is `"paid"`, setting and clearing the webhook writes a Build Output with `PLAN` `"paid"`; a profile without `plan` writes `"free"`.
  - local-server tests `dev uses the Paid caps`: `runnerConfig` (and so the runner's bindings) carries `plan: "paid"` by default and `"free"` with `dev --plan free`; the runner's miniflare bindings include `PLAN`.
  - Run `npm run build && npx vitest run cli/test/plan.test.ts cli/test/deploy.test.ts` (and the webhook and local-server test files) — Expected: FAIL.
- [ ] **Step 2: Implement.** `--plan <free|paid>` on `dev`, `deploy` and `upgrade` with the spec's help texts ("Docs and tool wording" → CLI), parsed by `parsePlanFlag` in the option callback (so a bad value stops before any work). `provision` and `runUpgrade` call `resolvePlan` with the account-bound runner after the account is known and before the Worker is deployed, log `planLine`, pass `plan` to `deployWorker`'s Build Output and save it in the profile's `site`. `webhook` passes `site.plan ?? "free"` to `applySchedule`. `runDev` passes `plan` (default `"paid"`) into `RunnerConfig`; the runner binds `PLAN`. Detection never throws (ledger 23).
- [ ] **Step 3: Run** `npm run build && npx vitest run cli/test` — Expected: PASS.
- [ ] **Step 4: Commit** `feat: deploy and upgrade detect the Workers plan and store it on the Worker; dev uses the Paid caps`

### Task 9: One write planner and statement builder for single writes (no behaviour change)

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
  - `writeStatements(ctx: Ctx, c: Collection, w: PlannedWrite, opts?: { prune?: boolean; assert?: boolean }): { statements: D1PreparedStatement[]; write: number }` — create: guarded INSERT; update: revision INSERT (when the content changes) + guarded UPDATE (today's SQL); then `formerSlugStatements`; `write` is the index of the INSERT/UPDATE; `assert: true` inserts the ledger 12 assertion right after it (used from Task 10).
- Consumes: `checkBatch`, `refIssues`, `throwUniqueIssues` logic (moved or reused, not copied).

- [ ] **Step 1: Write the failing test** in `entries.test.ts` `describe("write planner")`: `startWrite` + `finish` for a PATCH input with a bad type, a missing ref and a duplicate unique value returns the `FemtoError`s `updateEntry` throws for the same inputs (compare code, message, issues, hint); for a valid input it returns a `PlannedWrite` whose `change` equals what `updateEntry` saves; `edit` with `status: "published"` on a draft whose merged data lacks a required field returns the publish error, and with `status: "draft"` does not.
- [ ] **Step 2: Run** `npx vitest run worker/test/entries.test.ts` — Expected: FAIL (no module).
- [ ] **Step 3: Implement** the module and move the single writes onto it; the combined `edit` + status follows the spec's Controller's call (merged data validated once against the resulting status, then the status rules: publish time default, window and passed-`unpublishAt` checks, review flag cleared by the UPDATE's CASE, dates kept on unpublish). The single routes keep their answers, checks before the target, and `updatedAt` rewrite on a no-change PATCH.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS with no other test changed (round trips, rows written, revisions, warnings, messages identical).
- [ ] **Step 5: Commit** `refactor: single writes go through one write planner and statement builder`

### Task 10: `POST /api/<collection>/batch` up to the plan's batch maximum

**Files:**
- Create: `worker/src/core/batch.ts`, `worker/test/batch.test.ts`
- Modify: `worker/src/core/errors.ts` (`FemtoError.items`, `ItemError`), `worker/src/http/errors.ts` (`errorBody` copies `items`), `worker/src/http/routes.ts` (`api.post("/:c/batch")`, registered before the other `/:c` routes)
- Test: `worker/test/round-trips.test.ts`, `worker/test/query-plans.test.ts`

**Interfaces:**
- Consumes: `startWrite`, `writeStatements`, `sameContent`, `pruneStatement` (Task 9); `lookupStatements`, `readLookups`, `draftRefWarnings`, `refIssues`; `limitsOf` (Task 6).
- Produces (`batch.ts`):
  - `MAX_BATCH_BYTES = 10 * 1024 * 1024` (exported; the CLI imports it, ledger 25). No fixed item maximum: the route passes `limitsOf(c.env).batch`.
  - `interface BatchItem { id?: string; slug?: string | null; create?: boolean; data?: unknown; status?: Status; publishedAt?: string; unpublishAt?: string | null }`.
  - `parseBatchBody(text: string, maxItems: number): { items: unknown[] }` — `bad_request` for invalid JSON, a non-object body, `items` not an array, and 0 or more than `maxItems` items (Global Constraints message and hint with `<max>` = `maxItems`); per-item shape checks happen in `saveEntries`.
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
  - `unique values`: duplicate inside the batch flags both items (`already used by another item of this batch (items[4])`); a value another entry holds is flagged with today's message; a swap between two entries is refused with the two-batch hint; Review Focus 2 `two items that end with the same slug are both refused`.
  - `the batch size follows the plan`: on the default env (Free) 0 items and 101 items give 400 `bad_request` `A batch takes 1 to 100 items (received 101)` with hint `This site takes up to 100 items per batch. Send them in batches of 100; the CLI's entries batch does this for you.`; on `paidEnv()` 1,000 price updates are saved (every price checked) and 1,001 are refused with the hint naming 1000.
  - `the same entry twice` (by id, by slug, by both: `The batch names this entry more than once (items[2], items[7])`, hint `Put the changes into one item.`), `neither id nor slug`, `unknown item property` (`items[3].stauts`), `single collection refused`, `body over 10 MB` (Content-Length and an actual body), Review Focus 1 `malformed items are item errors, not 500s`.
  - `publish and schedule through status`: required fields enforced; a future `publishedAt` hidden from the public until then; a passed `unpublishAt` refused; review flag cleared; `"draft"` unpublishes keeping dates.
  - `references`: a missing reference is an item issue; a draft reference warns `items[1] (p-2001): data.maker points at …`; a reference to an entry the same batch publishes does not warn; `warnings` is `[]` when none.
  - `round-trips.test.ts` `a batch of 100 makes 3 round trips` (and 2 when every item is unchanged; and 3 for 1,000 items on `paidEnv()`); `query-plans.test.ts` `the batch's unique check uses entries_unique_<f>` (EXPLAIN of ledger 13's statement).
- [ ] **Step 2: Run** `npx vitest run worker/test/batch.test.ts` — Expected: FAIL (404).
- [ ] **Step 3: Implement** the route (ledger 3, with `limitsOf(c.env).batch` as `maxItems`) and `saveEntries`: shape checks, the same-entry and in-batch slug/unique checks (ledgers 2, 13), `startWrite` per item, one check batch (`lookupStatements` for all refs + one unique statement per unique field), `finish` per item with that item's slice of the results, the all-or-nothing error (ledger 16), then one write batch: per item `writeStatements(…, { prune: false, assert: true })` in item order, then one `pruneStatement` for all updated ids. The answer is built from what was written (no read after the write); warnings per ledger 15.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: POST /api/<collection>/batch saves up to the plan's maximum of entries (100 Free, 1000 Paid), all or nothing`

### Task 11: The batch under races and a busy database

**Files:**
- Modify: `worker/src/core/batch.ts` (write-batch error mapping, 503 hint)
- Test: `worker/test/batch.test.ts`, `worker/test/d1.test.ts`, `worker/test/webhook.test.ts`

**Interfaces:**
- Consumes: `holdWrite` (`worker/test/fixtures/held-db.ts`), `guardedDb` (`d1.ts`).
- Produces: `BATCH_RESEND_HINT = "The batch may have been saved. Sending the same batch again is safe: each item names its entry by id or slug, and items already saved come back unchanged."` (appended to the `unavailable` hint of the write batch).

- [ ] **Step 1: Write the failing tests:**
  - `batch.test.ts` `a change between check and write saves nothing`: with `holdWrite` on the write batch of a 100-item batch, (a) a concurrent PATCH of item 99's entry, (b) a concurrent create taking a `create` item's slug, (c) a concurrent write taking a unique value: each answers 409 `conflict` with the ledger 12 message and hint; in (a) `error.items` names index 99; none of the 100 items is written (entries, revisions, former slugs, `MAX(updated_at)`).
  - `d1.test.ts` `batch 503 retrySafe`: a transient error in the check batch → 503 `retrySafe: true`; in the write batch → `retrySafe: false` and the hint ends with `BATCH_RESEND_HINT`.
  - `webhook.test.ts` `the webhook sees one change`: a tick after a 100-item batch sends one POST.
- [ ] **Step 2: Run** `npx vitest run worker/test/batch.test.ts worker/test/d1.test.ts worker/test/webhook.test.ts` — Expected: FAIL in the 409 mapping and the hint.
- [ ] **Step 3: Implement** ledger 12 and the hint; the follow-up read after a failed write batch is one statement by id.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: a batch whose entries change while it is saved writes nothing and answers 409`

### Task 12: MCP: `save_entries`, `list_entries` paging, the site's numbers, no HTML anywhere

**Files:**
- Modify: `worker/src/mcp/server.ts` (`registerEntryTools`, `instructions`), `worker/test/fixtures/mcp-instructions.ts` (the expected text becomes a function of role and `PlanLimits`)
- Test: `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: `saveEntries`, `batchReads`, `parseBatchBody`'s count rule (Task 10), `listParamsFrom`, `readCollectionEntries` (Task 6), `limitsOf` (Task 6).

- [ ] **Step 1: Write the failing tests** in `mcp.test.ts`: `MCP never returns html` (`list_entries`, `get_entry`, `create_entry`, `update_entry`, `publish_entry`, `save_entries`: source in `data`, no `html`; `list_entries`'s input schema has no `html`); `save_entries creates only with create` (a slug without `create` → `isError` with `error.items[0].code === "not_found"`; with `create: true` → `result: "created"`); `save_entries carries destructiveHint`; `save_entries refuses an unknown item property` (`items[0].stauts`); `a contributor's save_entries schema has no status, and a status sent anyway is forbidden`; `save_entries over the site's max is refused` (101 items on Free → `isError`, hint naming 100); `tool texts carry the site's numbers`: on the default env the `list_entries` `limit` description reads `Entries per page, 1-100 on this site. Default 10. A larger number is lowered to 100. …`, the `save_entries` description starts `Create or update up to 100 entries` and ends `… then save in batches of 100. Each call is all or nothing; a series of calls is not.`, and the instructions' bulk line says `limit up to 100` and `batches of 100 (this site's maximum)`; on `paidEnv()` the same texts say 1000; the descriptions and instructions otherwise equal the spec's MCP texts.
- [ ] **Step 2: Run** `npx vitest run worker/test/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** with the spec's exact texts ("Docs and tool wording" → MCP, and the `save_entries` description under item 4), `<list max>`/`<batch max>` filled from `limitsOf(ctx.env)` as plain numbers (ledger 24); `limit` schema `z.number().int()` (the core lowers it); the bulk-change line goes into the workflow block for every role; item schema per ledger 18. Update `mcp-instructions.ts` to match.
- [ ] **Step 4: Run** `npx vitest run --project worker` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: MCP save_entries; list_entries pages with nextOffset; tool texts carry the site's maximums; MCP returns no HTML`

### Task 13: CLI: `entries batch` sized from the site, resent 503s, `More:` line

**Files:**
- Modify: `cli/src/commands/content.ts` (`entriesBatch`, `splitBatches`, registration, `entries list --limit` help, `humanEntries`), `cli/src/client.ts` (`ApiError.items/details/extra`, `RequestOptions.resend503`), `cli/src/output.ts` (`printError` prints `details`, merges `extra`), `cli/src/commands/guide.ts` (bulk-change sentence appended to an existing line)
- Test: `cli/test/commands.test.ts`, `cli/test/client.test.ts`, `cli/test/output.test.ts`, `cli/test/guide.test.ts`

**Interfaces:**
- Consumes: `MAX_BATCH_BYTES` (Task 10); `GET /api/me` `limits` (Task 6).
- Produces: `splitBatches(items: unknown[], maxItems: number, maxBytes: number): unknown[][]` (ledger 25); `entriesBatch(client: FemtoClient, collection: string, opts: { file: string }, io?: { log(line: string): void; readStdin?(): Promise<string> }): Promise<{ items: unknown[]; warnings: string[] }>`; `RequestOptions.resend503?: boolean` (a 503 is sent again up to 3 times whatever `retrySafe` says); ledger 17 fields on `ApiError`.

- [ ] **Step 1: Write the failing tests:**
  - `commands.test.ts` `entries batch sizes batches from the site`: a fake `/api/me` answering `limits: { list: 100, batch: 100 }` and a 250-item file → one `GET /api/me`, then 3 requests of 100, 100, 50 to `POST /api/<c>/batch`, lines `Saved items 1–100 (batch 1 of 3): 0 created, 98 updated, 2 unchanged` …, and a total; with `batch: 1000` → one request of 250; with no `limits` in the answer → batches of 100. A 422 on the second batch (of 100) → no third request, file-numbered item lines (`item 103 (p-0103): …`), `Saved: items 1–100 (batches 1–1 of 3). Not saved: items 101–250. Fix the file and run the same command again: items already saved come back unchanged.`, exit 1; `--json` error has `saved: { items: 100, batches: 1 }` and 0-based file indexes; `-` reads stdin; a file that is not a JSON array is an error before any request; `--json` success prints `{ items, warnings }` for the whole file.
  - `commands.test.ts` `items that pass 10 MB together go in more batches` (Review Focus 5): `splitBatches` of 1,000 items of ~25 KB with `maxItems` 1000 gives batches whose `JSON.stringify({ items })` is each ≤ `MAX_BATCH_BYTES` (UTF-8) and whose concatenation is the input in order; one item over the cap comes alone; through `entriesBatch`, the batch lines number items by their place in the file.
  - `commands.test.ts` `entries list prints More with nextOffset`: human output ends with `More: --offset 1000` when `hasMore`; nothing when not.
  - `client.test.ts` `entries batch resends a 503 even when retrySafe is false` (3 resends, then the error) and `other writes do not`.
  - `guide.test.ts`: the guide contains the bulk-change sentence and still fits 60 lines.
- [ ] **Step 2: Run** `npm run build && npx vitest run cli/test/commands.test.ts cli/test/client.test.ts cli/test/guide.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Batches go one at a time. `--limit` help: `Entries per page (default 10; up to 100 on Workers Free, 1,000 on Workers Paid; a larger number is lowered)`; `entries batch` description: `Create or update the entries in a JSON file of items. Sent in batches of the site's size (100 on Workers Free, 1,000 on Workers Paid); each batch is all or nothing; the file as a whole is not`. Guide sentence: `To change many entries: entries list --json (follow nextOffset), compute the new values once, then entries batch <collection> --file items.json.`
- [ ] **Step 4: Run** `npm run build && npx vitest run cli/test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: femtocms entries batch sends a file in batches of the site's size and stops at the first that fails`

### Task 14: `upgrade` and `deploy` print the "Action needed" notes

**Files:**
- Create: `cli/assets/upgrade-notes.json`, `cli/src/deploy/upgrade-notes.ts`, `cli/test/upgrade-notes.test.ts`
- Modify: `cli/src/commands/deploy.ts` (`runUpgrade`, `provision`, `Provisioned`), `cli/src/commands/deploy-local.ts` (`runDeploy` prints after the summary), `CHANGELOG.md` (`## Unreleased` with the spec's four `### Action needed` bullets, word for word)
- Test: `cli/test/deploy.test.ts`

**Interfaces:**
- Consumes: `runUpgrade` returning `{ url, plan }` and `Provisioned.plan` (Task 8).
- Produces (`upgrade-notes.ts`): `interface UpgradeNote { version: string; text: string; render: boolean; php: boolean }`; `NOTES_FROM = "0.18.0"`; `NOTES: UpgradeNote[]` (from the JSON); `notesBetween(from: string | null, to: string, notes = NOTES): { notes: UpgradeNote[]; unknownFrom: boolean; olderThanNotes: boolean }` (`from ≥ to` → none; unparsable `from` → all with `unknownFrom`); `actionNeededLines(from: string | null, to: string, notes = NOTES): string[]` (the spec's "What is printed" block, render/php/older/could-not-read lines; `[]` when nothing); `productionVersion(url: string, fetchImpl: typeof fetch): Promise<string | null>` (never throws; `x.y.z` only).
- Produces: `runUpgrade(...)` returns `{ url, plan, from: string | null, to: string, actionNeeded: UpgradeNote[] }`; `Provisioned.previousVersion: string | null`.

- [ ] **Step 1: Write the failing tests:**
  - `upgrade-notes.test.ts` `upgrade notes match the CHANGELOG`: parse CHANGELOG.md; for every `## x.y.z` heading at or above `NOTES_FROM` and for `## Unreleased` (ledger 4), the `### Action needed` bullets (lines starting `- ` up to the first non-bullet line) equal that version's notes' texts in order; 0.18.0 has five, the Unreleased (0.19.0) section four; `render` true exactly when the text contains `` `femtocms/render` ``, `php` exactly when it contains `femtocms php`; versions valid and sorted; `format: 1`, `from: "0.18.0"`.
  - `notes between two versions`: 0.17.1 → 0.19.0 gives 0.18.0's and 0.19.0's notes; 0.18.0 → 0.19.0 only 0.19.0's; 0.15.0 → 0.19.0 both plus the before-0.18.0 line; 0.19.0 → 0.19.0 none; `null` and `"0.19"` give all with the could-not-read line; `a php note adds the PHP hosting line` (a synthetic note list with `php: true` passed to `actionNeededLines`: the spec's PHP line follows the render line); the before-0.18.0 line comes last.
  - `deploy.test.ts` `upgrade prints action needed after Updated`: a fake `/api` answering `{ version: "0.17.1" }` (read before migrations: assert call order) prints `Action needed (production ran 0.17.1, now <VERSION>):`, the note lines with `[femtocms/render]` on render notes, and the render line; `--json` returns `url`, `plan`, `from`, `to`, `actionNeeded`; an `/api` that fails still upgrades and prints every note under the could-not-read line. Use `to` = the package `VERSION`; where the test needs 0.19.0 notes printed, it stubs nothing and asserts by the notes file's own versions above `from`.
  - `deploy.test.ts` `deploy prints notes only when production answered a version`: a saved profile whose `/api` answers 0.18.0 prints the later notes; a first deploy, or a profile whose `/api` fails, prints no notes and no could-not-read line.
- [ ] **Step 2: Run** `npm run build && npx vitest run cli/test/upgrade-notes.test.ts cli/test/deploy.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** The JSON holds 0.18.0's five bullets and 0.19.0's four (spec "Docs and CHANGELOG"), word for word. `runUpgrade` reads the version before `checkProduction`, prints after `Updated:`. Reading and printing are wrapped so nothing can throw (the rule of `reportImageFieldIssues`).
- [ ] **Step 4: Run** `npm run build && npx vitest run cli/test` — Expected: PASS; `npm pack --dry-run 2>&1 | grep upgrade-notes` lists `cli/assets/upgrade-notes.json`.
- [ ] **Step 5: Commit** `feat: upgrade and deploy print the action-needed notes of the releases they cross`

### Task 15: Reference, README and CHANGELOG

**Files:**
- Modify: `docs/reference.md`, `README.md`, `CHANGELOG.md`

**Interfaces:**
- Consumes: the behaviour of Tasks 1–14; the spec's "Docs and tool wording", item 6 and "Docs and CHANGELOG" texts.

- [ ] **Step 1: Write** the reference changes in the places the spec's "Docs and CHANGELOG" lists: "Reading a whole collection" with the spec's `loadAll` and its plan sentence, the browser example "the latest 20 news, with their bodies" with the spec's one-request `latest` (the sentence "Markdown fields come back twice" goes); the HTTP list parameters with "100 on Workers Free, 1,000 on Workers Paid", the answer shape and "every page holds `limit` entries, except the last", the on/off rule, unknown parameters, `html=1` on the single GET, `GET /api/me` with `plan` and `limits`, `POST /api/:collection/batch` in the Entries line with body, answer and error (`422`, ledger 1; the batch max by plan; 10 MB); a new "Saving many entries at once" subsection under "Entries, drafts and publishing" with the spec's Writing bullets; the Workers plan where `deploy`, `upgrade` and `dev` are documented (detection, `--plan`, local `dev` uses the Paid caps with the spec's sentence, only the CLI sets it, `upgrade` detects again); the MCP table (`save_entries` under Entries, all roles, destructive hint); the CLI table (`entries batch`, `entries list --limit`, `--plan`); "Upgrade": the notes, `upgrade --json` (`plan` too), `deploy`, and what to do about `femtocms/render` and PHP hosting.
- [ ] **Step 2: Write** README (`entries batch` in the commands table; one sentence that `upgrade` prints what else to change; one that the site's caps follow its Workers plan) and the CHANGELOG `## Unreleased` `### Added` and `### Changed` bullets of the spec (the default-list CPU number is left as `<measured>` for the controller).
- [ ] **Step 3: Check** `grep -n "max 100\|come back twice\|1-100\|1–1000\|fewer entries than\|may return fewer" docs/reference.md README.md` — Expected: only the media list's and embeds' `data-limit` 100 remain; `grep -c "100 on Workers Free" docs/reference.md` is at least 2; every spec wording bullet is present (`grep -c` for three of them).
- [ ] **Step 4: Run the gate** `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: PASS.
- [ ] **Step 5: Commit** `docs: 0.19.0 reference, README and CHANGELOG (plan-based caps, html=1, batch writes, upgrade notes)`

---

## Acceptance on real Cloudflare (controller, not an implementer task)

Run by the controller after the final review, exactly as the spec's "Acceptance on real Cloudflare (controller, after the final review)" lists it: a throwaway `femtocms-accept019-<suffix>` site from the branch build (`npm pack`), deployed first with `npx femtocms@0.15.0 deploy`; `femtocms-site` and `daiwa-cms` untouched. Record the date, D1 region and client location; CPU from `wrangler tail` (`cpuTime`), p50/p90 over at least 20 requests. **The acceptance account is on Workers Paid:** Paid caps are measured directly; Free caps are measured on the same site after `upgrade --plan free`, where a request over 10 ms is recorded (and reported to the owner) but not stopped.

1. Seed ~3,600 entries with `d1 execute --remote` (2,630 products of ~2.2 KB with unique `code` and a `maker` reference; 400 news with ~1 KB and 400 with ~5 KB Markdown bodies).
2. `upgrade` with the branch build: `Workers plan: Paid (detected)`, `/api/me` `paid` 1000/1000; the `Action needed (production ran 0.15.0, now 0.19.0)` block lists 0.18.0's and 0.19.0's notes, the render line and the before-0.18.0 line, no php line; `--json` (second run prints nothing) has `plan`, `from`, `to`, `actionNeeded`. Record the migration's rows written.
3. Paid lists at `limit=1000` (cold and warm): `fields=title,code,price`; full products; `html=1` on 1 KB and 5 KB news; `expand=maker`. Record p50/p90 CPU, wall time, bytes uncompressed and on the wire, rows read, 1,000 items each. The whole product collection with `fields=title,code,price&limit=1000` + `nextOffset` vs `limit=100` × 27 (expected 3 requests, ~870 KB, ~5,600 rows). `?total=yes` and `?order=x` give 400, `?_=1` does not.
4. Free lists (`upgrade --plan free`): the same requests answer `limit: 100` with 100 items; p50/p90 CPU for each; a default 1 KB-news list at `limit=100` against 0.18.0's 12/25 ms (this number goes into the CHANGELOG); every warm p90 above 10 ms reported to the owner. `upgrade` back to Paid (detected).
5. Paid writes: 100 sequential `PATCH`es vs one 100-item batch vs one 1,000-item batch (wall time, rows read/written, CPU, statement count, errors; the 1,000 well inside D1's 30 s); all 2,630 prices +3 % via `entries batch --file` (3 requests; every price checked; revisions +2,630); the same file again (all `unchanged`, ~0 rows written); 3 `create: true` products created; 3 other slugs without `create` → `not_found`, nothing saved.
6. Free writes (`upgrade --plan free`): 101 items refused with the hint naming 100; 100-item batches' CPU p50/p90 over 20 runs against 10 ms; `entries batch --file` sends batches of 100. Back to Paid.
7. All or nothing on real D1: invalid item 57 writes nothing; a guard failing at item 99 (a parallel single write in a loop until it lands) writes nothing and answers 409; a batch renaming an entry to another entry's slug answers 422 with that item's `conflict` (found before writing, ledger 13), and the same slug taken by a parallel write between check and write answers 409; both write nothing (count revisions, `MAX(updated_at)`).
8. Load: 4 `entries batch` runs in parallel on disjoint products; record 503s and whether the CLI's resend finished them; no lost or doubled writes.
9. Size: create batches near 10 MB (100 × ~100 KB, 1,000 × ~10 KB) succeed or fail with a clear, recorded error (settles whether the cap must be lower); a file whose items pass 10 MB together is split by `entries batch`.
10. Pages: a served page and an `embed.js` page with `data-limit="20"` over 5 KB news show 20 items with rendered bodies from one request each; an article page renders its body.
11. Webhook: one 1,000-item batch → exactly one POST; `/api/me` still `paid` after `webhook` set and clear.
12. `femtocms destroy --confirm femtocms-accept019-<suffix>`; check the Worker, D1 and R2 are gone.

Then the controller writes the measured numbers into the CHANGELOG, bumps the version, renames `## Unreleased` to `## 0.19.0 (<date>)`, and asks the owner before pushing the tag.
