# femtocms field indexes (0.23.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A top-level field can carry `"index": true` or `"index": { "sort": "<sort= value>" }`; femtocms creates, keeps and drops a matching D1 index, keeps statistics present with `PRAGMA optimize`, and list queries use it. Plus a longer D1 read retry and a render error that names status and collection.

**Architecture:** query.ts gains one function that turns (field, sort) into the index's column list using the same `orderKeys`/`orderSql` the list query uses, so equality with the emitted SQL holds by construction. The pure `unique-index.ts` becomes `indexes.ts`: it computes the wanted indexes (unique and field) from the stored definitions and the DDL to reach them; the Worker, the local runner and the CLI apply it and then run `PRAGMA optimize`. Field indexes are partial (`WHERE <field> IS NOT NULL`), so entries without the field (other collections) cost no index rows.

**Tech Stack:** TypeScript, Cloudflare Workers + D1 (SQLite), zod 4, vitest with @cloudflare/vitest-plugin (miniflare D1), commander CLI.

**Spec:** `docs/superpowers/specs/2026-12-17-femtocms-field-index-design.md` (binding). Real-D1 evidence: `/private/tmp/claude-501/s/072172784103/scratchpad/idx-spike-report.md`.

## Global Constraints

- Very small: remove before adding. No raw SQL or index names in a definition; the definition speaks field names and `sort=` syntax.
- Never silently ignore a mistaken input: a bad `index` value is refused with `validation_failed` and an issue at `fields[i].index` (or `fields[i].index.sort`) whose message says what is allowed.
- Never fail a list because an index is missing or statistics are stale. Never use `INDEXED BY`.
- Free-plan CPU and D1 row writes matter: partial indexes; at most 5 fields with `index` per collection; `PRAGMA optimize`, never `ANALYZE` (a full scan) in product code.
- Code, comments, docs and CHANGELOG in English. Do not bump the version or write a release commit. Never touch a real Cloudflare resource.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never bare `git stash`.
- Release gate: `npm run build:worker && npm run typecheck && npm test && npm run build` (about 26 "Network connection lost" lines are known noise). Redirect long output to a file under `/private/tmp/claude-501/s/072172784103/scratchpad/` and read its tail.

## Rulings (decided here; the spec left them to the builder)

1. **Index shape.** `index: true` means the public default order, i.e. exactly `sort=-publishedAt,-createdAt` (same ORDER BY: `published_at DESC, created_at DESC, id ASC`). Columns: `collection_id, json_extract(data, '$.<f>'), <orderSql of the public keys, id last>`, with `WHERE json_extract(data, '$.<f>') IS NOT NULL`. Indexes are shaped for the **public** list (what pages render); a staff list with an ascending nullable key differs and is not served. Documented.
2. **Names.** `entries_index_` + enc(field) + for each order key (`_1` desc / `_0` asc) + enc(key name), where enc is the existing unique encoding (`_`→`__`, uppercase `X`→`_x`). `index: true` on `category` → `entries_index_category_1published_at_1created_at`. Injective because after a single `_` a digit only ever starts a key. Indexes are shared across collections by name (as unique ones are); a trashed collection keeps its indexes until the trash is emptied.
3. **Unique + index.** A unique field's `entries_unique_<f>` is not wanted when any field index on the same field name is wanted (any collection): the field index starts with `(collection_id, f)` and serves the unique check (verified: `=`, `IN (json_each)`, and the MULTI-INDEX OR guard all use a partial index). Unique indexes keep their current, non-partial DDL.
4. **Allowed types.** Fields whose list kind allows `eq` (text, textarea, markdown, number, boolean, datetime, single select, image, file, reference). Refused: multiple select, list, json, any field inside a `list`, and a field named like a built-in list key (`createdAt`, `updatedAt`, `publishedAt`, `unpublishAt`, `slug`): a filter on that name reads the entry's own column. `index: false` is accepted and means no index (like `unique: false`). `{ "sort": "" }` (no keys) is refused: use `true`. At most **5** fields with an index per collection.
5. **Statistics.** Every index sync runs `PRAGMA optimize` after its DDL, whether or not there was DDL (Worker: collection create/update, empty trash, import; local runner start; CLI deploy and upgrade). A batch write that created at least one entry runs it too (growth trigger, cheap: about 14 rows read, 0 written on D1). It is best effort everywhere: a failure is logged (Worker `console.error`, CLI a warning line) and never fails the operation.
6. **Cost report.** When the DDL of a Worker sync wrote 1,000 rows or more (D1 `meta.rows_written` of the CREATE statements), `createCollection`/`updateCollection` add a warning naming the count and the Free plan's 100,000 rows/day.
7. **Stats must not make today's lists worse.** With statistics, a staff draft or pending list of a site with one large collection becomes `SCAN entries` (measured: 3,010 rows read for 10 drafts). The status term of draft and pending lists is wrapped in `unlikely(...)` (measured: 21 rows read).
8. **D1 read retry.** 4 tries; waits `100·2^(n-1) · (1 + random())` ms: 100–200, 200–400, 400–800 (about 0.7–1.4 s in all). Writes still go once.
9. **Render error.** `femtocms/render` already throws `HTTP <status> for <collection>[/<key>]` (lib.ts); unchanged. The Worker's `coreLoader` now rethrows a failure (other than not found) as `Error("HTTP <status> for <collection>[/<key>]: <message>", { cause })`, status from a `FemtoError`, else 500.
10. **Upgrade note.** None: `upgrade` builds the indexes and statistics itself; nothing for the owner to do.
11. **`check` warning** about templates filtering on unindexed fields: not built (deferred).

## Review Focus

1. **Statistics change existing plans.** After `PRAGMA optimize`, the existing public, staff, draft, pending, slug and unique-check plans must stay as good as without stats, on a single-collection site and a multi-collection site. Task 6 tests both.
2. **Result order with an index present vs absent.** Entries missing the sort field, `false` vs `true` vs missing booleans, ties broken by `id`: the same ids in the same order (pages 1 and 2) with and without the index. Task 4 tests it.
3. **Two collections, same field name, different `index` shapes** (or one unique, one indexed): both indexes exist, the unique check of the unique-only collection still uses an index, and removing one collection's index keeps the other's. Task 3 (DDL) and Task 4 (D1).
4. **A definition that renames or removes a field named in another field's `index.sort`**: refused with an issue at that `index.sort`, not a silent stale index. Task 2.
5. **`PRAGMA optimize` refused or failing** (a D1 that rejects it): collection updates, batches, deploy and upgrade still succeed and say nothing alarming. Tasks 4, 5, 6.

---

### Task 1: Index columns from query.ts

**Files:**
- Modify: `worker/src/core/query.ts`
- Test: `worker/test/query.test.ts`

**Interfaces:**
- Produces:
  - `export function indexableField(f: FieldDef): boolean` — `fieldKind(f)` is not null and its ops include `"eq"`.
  - `export const BUILTIN_KEYS: readonly string[]` — `Object.keys(BUILTIN)` (createdAt, updatedAt, publishedAt, unpublishAt, slug).
  - `export function indexOrder(fields: FieldDef[], sort: string | true): { keys: { name: string; desc: boolean }[]; sql: string }` — `true` means `"-publishedAt,-createdAt"`. `keys` are the parsed sort keys (no `id`); `sql` is `orderSql` of the public (`staff = false`) order keys **including** the trailing `id ASC`. Throws the same `FemtoError` `bad_request` that `orderKeys` throws for an unknown or multi-select key.
- `resolveColumns` takes `{ fields: FieldDef[] }` instead of a whole `Collection` (callers unchanged).

- [ ] **Step 1: Write the failing tests** in `query.test.ts`, `describe("indexOrder")`:
  - `indexOrder(fields, true).sql` equals `DEFAULT_ORDER_SQL` and its keys are `[{name:"publishedAt",desc:true},{name:"createdAt",desc:true}]`.
  - For `fields = [category select, recommended boolean]`, `indexOrder(fields, "-recommended,-publishedAt").sql` equals the text after `ORDER BY ` and before ` LIMIT` in `buildListQuery({fields,...}, { sort: "-recommended,-publishedAt" }, "public", NOW, 100).sql`, and equals `"json_extract(data, '$.recommended') IS NULL, json_extract(data, '$.recommended') DESC, published_at DESC, id ASC"`.
  - Same equality for `"code"` (text, ascending) and `" -recommended , slug "` (spaces trimmed; slug ascending gets `slug IS NULL, `).
  - `indexOrder(fields, "nope")` throws `Field cannot be used in sort: "nope"`; a multi-select key throws the multi-select message.
  - `indexableField`: true for text, number, boolean, datetime, select, image, file, reference; false for select with `multiple: true`, list, json.
- [ ] **Step 2:** `npx vitest run --project worker worker/test/query.test.ts` — FAIL (not exported).
- [ ] **Step 3:** Implement in `query.ts` reusing `orderKeys(cols, sort, false)` and `orderSql`.
- [ ] **Step 4:** Same command — PASS.
- [ ] **Step 5:** Commit `feat: index order columns from the list query's own order keys`.

### Task 2: `index` in the collection definition

**Files:**
- Modify: `worker/src/core/types.ts` (`FieldDef.index?: boolean | { sort: string }`), `worker/src/core/collection-def.ts`
- Test: `worker/test/collections.test.ts` (or the file that already tests `parseCollectionInput` refusals; keep them together)

**Interfaces:**
- Consumes: `indexableField`, `BUILTIN_KEYS`, `indexOrder` (Task 1).
- Produces: `export const MAX_INDEXES = 5` in `collection-def.ts`. Stored definitions keep `index` as given (`true`, `false` or `{ sort }`).

zod: `index: z.union([z.boolean(), z.strictObject({ sort: z.string() })]).optional()` in `fieldSchema`. Cross-field checks in `checkFields` (top-level pass gets the top-level `fields` to resolve sort keys):

| Input | Issue path | Message |
|---|---|---|
| `index` on a nested field (truthy) | `fields[i].fields[j].index` | `index applies only to top-level fields, not to fields inside a list` |
| not `indexableField` | `fields[i].index` | `index applies only to fields a list can filter with =: text, textarea, markdown, number, boolean, datetime, select (not multiple), image, file, reference` |
| name in `BUILTIN_KEYS` | `fields[i].index` | `"<name>" is also a built-in list key: filter[<name>] and sort=<name> read the entry's own <name>, so an index on this field would never be used. Rename the field to index it` |
| `sort` with no keys after trimming | `fields[i].index.sort` | `index.sort names no keys`, expected `a sort= value such as "-recommended,-publishedAt", or index: true for the default order` |
| `indexOrder` throws | `fields[i].index.sort` | the thrown message, `expected` = the thrown hint, `received` = the sort string |
| more than `MAX_INDEXES` truthy `index` | `fields` | `At most 5 fields may have an index (this definition has N)`, expected `at most 5` |

- [ ] **Step 1: Write failing tests**, one per row, plus: `index: true`, `index: false`, `index: {sort:"-recommended,-publishedAt"}` are accepted and stored as given (create, then `getCollection` returns them); `index: "yes"` and `index: {sort:"x", extra:1}` are refused by zod at `fields[0].index`; an update that renames `recommended` (renamedFrom) but keeps `index.sort: "-recommended"` on another field is refused at that `index.sort` (Review Focus 4); removing the field named in another field's `index.sort` is refused the same way.
- [ ] **Step 2:** Run `npx vitest run --project worker worker/test/collections.test.ts` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat: index on a field in the collection definition`.

### Task 3: Wanted indexes and their DDL (pure)

**Files:**
- Rename: `worker/src/core/unique-index.ts` → `worker/src/core/indexes.ts` (keep its "Pure: no D1, Env or Ctx imports" header; update every importer, including `cli/src/local-runner.ts`, `cli/src/deploy/schema-check.ts`, the tests)
- Rename: `worker/test/unique-index.test.ts` → `worker/test/indexes.test.ts`
- Test: `worker/test/indexes.test.ts`, `cli/test/schema-check.test.ts`, `cli/test/deploy.test.ts` (renamed constant only)

**Interfaces:**
- Consumes: `indexOrder` (Task 1).
- Produces (all in `indexes.ts`):
  - `uniqueIndexName(field)` unchanged.
  - `export function fieldIndexName(field: string, keys: { name: string; desc: boolean }[]): string` (Ruling 2).
  - `export const INDEX_STATE_SQL` — like `UNIQUE_INDEX_STATE_SQL` (renamed; the old name is removed) but listing indexes whose name starts with `entries_unique_` or `entries_index_`.
  - `export function indexDdl(rows: { k: string; v: string }[]): string[]` — replaces `uniqueIndexDdl`. Wanted = unique indexes (as today) ∪ field indexes from every truthy `index` of every collection's top-level fields, deduped by name; then a unique index is removed from the wanted set when a field index on the same field name is wanted (Ruling 3). A stored field whose `index` cannot be shaped (indexOrder throws) is skipped, never fatal. Field index DDL: `CREATE INDEX IF NOT EXISTS <name> ON entries(collection_id, json_extract(data, '$.<f>'), <indexOrder(...).sql>) WHERE json_extract(data, '$.<f>') IS NOT NULL`. Order of output: creates sorted by name, then drops sorted by name (as today).
  - `export async function syncIndexesVia(read, apply): Promise<string[]>` — replaces `syncUniqueIndexesVia`, same contract.
  - `export const OPTIMIZE_SQL = "PRAGMA optimize"`.

- [ ] **Step 1: Write failing tests** (move the existing unique tests over, renamed):
  - `fieldIndexName("category", [{name:"publishedAt",desc:true},{name:"createdAt",desc:true}])` = `"entries_index_category_1published_at_1created_at"`; `fieldIndexName("a_b", [{name:"code",desc:false}])` = `"entries_index_a__b_0code"`; the names of `("a",[-x])`, `("a",[+x])`, `("a_x",[])`, `("aX",[])`, `("a_1x",[])` are 5 distinct values even lowercased.
  - `indexDdl` for `{category select, index:true}` gives exactly `CREATE INDEX IF NOT EXISTS entries_index_category_1published_at_1created_at ON entries(collection_id, json_extract(data, '$.category'), published_at DESC, created_at DESC, id ASC) WHERE json_extract(data, '$.category') IS NOT NULL`.
  - `{category, index:{sort:"-recommended,-publishedAt"}}` gives `... ON entries(collection_id, json_extract(data, '$.category'), json_extract(data, '$.recommended') IS NULL, json_extract(data, '$.recommended') DESC, published_at DESC, id ASC) WHERE ...`.
  - `{sku text unique, index:true}` gives the field index and no `entries_unique_sku`; an existing `entries_unique_sku` is dropped.
  - Two collections: A `{sku unique}`, B `{sku index:true}` → only the field index (Review Focus 3). A `{category index:true}`, B `{category index:{sort:"code"}}` → both.
  - `index:false` and no index → nothing; existing `entries_index_old` with no definition → `DROP INDEX IF EXISTS entries_index_old`.
  - A stored definition with `index:{sort:"gone"}` → no DDL for it and no throw.
  - `syncIndexesVia` calls apply only when there is DDL (moved test).
  - CLI tests: replace `UNIQUE_INDEX_STATE_SQL` by `INDEX_STATE_SQL` (no behaviour change in this task).
- [ ] **Step 2:** `npx vitest run --project worker worker/test/indexes.test.ts` — FAIL.
- [ ] **Step 3:** Implement; rename imports everywhere (`grep -rn "unique-index\|UNIQUE_INDEX_STATE_SQL\|uniqueIndexDdl\|syncUniqueIndexesVia" cli worker` is empty afterwards).
- [ ] **Step 4:** `npx vitest run --project worker worker/test/indexes.test.ts && npx vitest run --project node cli/test/schema-check.test.ts cli/test/deploy.test.ts && npm run typecheck` — PASS.
- [ ] **Step 5:** Commit `feat: wanted field indexes and their DDL`.

### Task 4: The Worker keeps the indexes and statistics; plans in local D1

**Files:**
- Create: `worker/src/core/sync-indexes.ts`
- Modify: `worker/src/core/unique.ts` (remove `syncUniqueIndexes`), `worker/src/core/collections.ts`, `worker/src/core/trash.ts`, `worker/src/core/transfer.ts`, `worker/test/setup.ts`
- Test: `worker/test/indexes.test.ts` (D1 part), `worker/test/migrations.test.ts` (renamed call)

**Interfaces:**
- Consumes: `indexDdl`, `syncIndexesVia`, `INDEX_STATE_SQL`, `OPTIMIZE_SQL` (Task 3); `buildListQuery`.
- Produces:
  - `export async function syncIndexes(db: D1Database): Promise<{ ddl: string[]; rowsWritten: number }>` — applies the DDL in one `db.batch`, sums `meta.rows_written` of its CREATE statements, then `optimizeStats(db)`.
  - `export async function optimizeStats(db: D1Database): Promise<void>` — runs `OPTIMIZE_SQL`; on any error `console.error("femtocms: PRAGMA optimize failed:", err)` and returns.
  - `createCollection`/`updateCollection`: when `rowsWritten >= 1000`, push warning `Indexing wrote <n, en-US grouping> rows to D1 (Workers Free allows 100,000 row writes a day). Each later write of an entry that has an indexed field writes one more row per index.`

`setup.ts` `beforeEach`, after deleting rows: drop every index named `entries_unique_%` or `entries_index_%` (read the names from `sqlite_master`), then `DROP TABLE IF EXISTS sqlite_stat1` and `ANALYZE sqlite_schema` (this resets the cached statistics; verified locally), so every test starts with the plans of a site without statistics.

- [ ] **Step 1: Write failing tests** (`describe("field indexes in D1")`). Fixture helper: a `products` collection `{title text, code text, sku text unique, group text index:true, category select [c1..c5] index:{sort:"-recommended,-publishedAt"}, recommended boolean}` and a `news` collection `{title}`, created with `createCollection`; then 300 published products inserted with `saveEntries`/batch or raw `INSERT` (groups of 3–5, categories skewed 52/27/16/4/2 %, recommended 12 % true / 58 % false / 30 % missing, distinct `publishedAt`), plus 20 news; then `syncIndexes(env.DB)` (which runs `PRAGMA optimize`). Plans are `EXPLAIN QUERY PLAN` of `buildListQuery(c, params, "public", NOW, 100).sql` with its binds:
  - `filter: { group: "g7" }` (default order): plan contains `USING INDEX entries_index_group_1published_at_1created_at` and not `TEMP B-TREE`, not `SCAN entries`.
  - `filter: { category: "c1", group: { ne: "g7" } }, sort: "-recommended,-publishedAt", limit: 8`: `USING INDEX entries_index_category_1recommended_1published_at` and no `TEMP B-TREE`; the same also **before** `PRAGMA optimize` (fresh stats reset, index created by `syncIndexes`' DDL: assert by resetting stats as setup does, then planning).
  - `filter: { sku: "S-12" }`: `USING INDEX entries_unique_sku` (a temp B-tree is allowed).
  - The unique check still uses an index when `sku` also has `index: true` (update the definition): `uniqueLookupSql("sku")`, `batchUniqueSql("sku")` and `uniqueGuard` plans name `entries_index_sku_...`.
  - Missing index (Review Focus 2): for both list params above, the ids and `hasMore` of pages 1 and 2 (`offset` = limit) through `readCollectionEntries` are identical with the indexes present and after `DROP INDEX` of both (and after a fresh stats reset).
  - Lifecycle: `updateCollection` removing `index` drops it; adding it back creates it; trash + empty trash drops it; a second collection with the same `group index:true` keeps it while either needs it.
  - Warning: a collection with 1,000+ entries holding `code`, then an update adding `index:true` on `code` → `warnings` contains `Indexing wrote 1,0` (prefix check) ; fewer entries → no such warning.
  - `optimizeStats` swallows errors: with a `D1Database` stub whose `prepare(...).run()` rejects, it resolves and `console.error` was called (spy).
- [ ] **Step 2:** `npx vitest run --project worker worker/test/indexes.test.ts` — FAIL.
- [ ] **Step 3:** Implement `sync-indexes.ts`, replace `syncUniqueIndexes` call sites (collections create/update, trash empty, import) with `syncIndexes`, add the warning, update `setup.ts`.
- [ ] **Step 4:** `npx vitest run --project worker` — PASS (whole Worker suite: setup changed).
- [ ] **Step 5:** Commit `feat: keep field indexes and statistics in the Worker`.

### Task 5: CLI and local runner apply the indexes and statistics

**Files:**
- Modify: `cli/src/deploy/schema-check.ts` (`syncUniqueIndexesRemote` → `syncIndexesRemote`), `cli/src/commands/deploy.ts` (`indexUniqueFields` → `indexFields`), `cli/src/local-runner.ts`
- Test: `cli/test/schema-check.test.ts`, `cli/test/deploy.test.ts`, the local-runner test file if one covers `indexUniqueFields` (`grep -rn indexUniqueFields cli/test`)

**Interfaces:**
- Consumes: `syncIndexesVia`, `INDEX_STATE_SQL`, `OPTIMIZE_SQL` (Task 3).
- Produces: `export async function syncIndexesRemote(run: Runner, d1Id: string, warn: (s: string) => void): Promise<string[]>` — one read; one `runSql` of the DDL joined by `;\n` when there is any (failure throws `Could not index the fields: ...` as today's wording pattern); then one `runSql(OPTIMIZE_SQL)` whose failure calls `warn("Could not refresh the query statistics (PRAGMA optimize): <cf output first line>. Lists still work; the next deploy or upgrade tries again.")` and does not throw.
- deploy/upgrade log line when DDL ran: `Indexing fields` (was `Indexing unique fields`). Local runner: `Indexed fields`, and it runs `OPTIMIZE_SQL` best effort after its sync.

- [ ] **Step 1: Write failing tests:** remote sync with no DDL still sends exactly one `PRAGMA optimize` after the state read; with DDL it sends DDL then optimize, in that order; an optimize failure resolves with the DDL and `warn` called once with a message containing `PRAGMA optimize`; a DDL failure still rejects with the existing message pattern. In `deploy.test.ts`, the existing ordering assertions (state read once, after migrations) still hold and `PRAGMA optimize` appears once in both deploy and upgrade.
- [ ] **Step 2:** `npx vitest run --project node cli/test/schema-check.test.ts cli/test/deploy.test.ts` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same command plus `npm run typecheck` — PASS.
- [ ] **Step 5:** Commit `feat: deploy, upgrade and dev keep field indexes and statistics`.

### Task 6: Lists stay good with statistics; growth refresh

**Files:**
- Modify: `worker/src/core/query.ts` (`visibleWhere`), `worker/src/core/batch.ts` (`saveEntries`)
- Test: `worker/test/query-plans.test.ts`, `worker/test/batch.test.ts`, `worker/test/query.test.ts` (SQL text assertions that change)

**Interfaces:**
- Consumes: `optimizeStats` (Task 4).
- `visibleWhere`: status `draft` → `unlikely(status = ?)`; `pending` → `unlikely(status = 'draft')` (the `review_requested_at IS NOT NULL` term unchanged). `published` and `all` unchanged.
- `saveEntries`: after the batch statement succeeded and at least one item created an entry, `await optimizeStats(ctx.db)`.

- [ ] **Step 1: Write failing tests** in `query-plans.test.ts`, a new `describe("query plans with statistics")` with two fixtures run through the same assertions — (a) one collection of 3,000 entries, 10 drafts (2 with review requested), 5 trashed; (b) three collections of 2,600 / 200 / 30 entries, 1 in 50 a draft — then `PRAGMA optimize`:
  - public default order: `USING INDEX entries_recent`, no `TEMP B-TREE`; `sort=-publishedAt`: `entries_status`, no `TEMP B-TREE`; staff `status=all`: `entries_recent`; slug lookup: `entries_slug`.
  - draft and pending default order (the SQL `buildListQuery` emits for `status: "draft"`/`"pending"` as admin): `USING INDEX entries_status (collection_id=? AND deleted_at=? AND status=?)` and not `SCAN entries`; in fixture (a), running it reads fewer than 100 rows (`meta.rows_read`).
  - The existing no-statistics tests in the file keep passing with the new `unlikely(...)` SQL (update their literal SQL to what `buildListQuery` now emits).
  - `batch.test.ts`: a batch that creates entries runs `PRAGMA optimize` once (spy on a wrapped `ctx.db.prepare` recording SQL); an update-only batch does not; a failing optimize (stub) does not fail the batch.
- [ ] **Step 2:** `npx vitest run --project worker worker/test/query-plans.test.ts worker/test/batch.test.ts` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run --project worker` — PASS (rows-read and list-order tests included).
- [ ] **Step 5:** Commit `fix: draft lists keep their index once statistics exist; batches refresh statistics`.

### Task 7: Longer D1 read retry

**Files:**
- Modify: `worker/src/core/d1.ts`
- Test: `worker/test/d1.test.ts`

**Interfaces:** `READ_TRIES = 4`; wait before retry `n` (1-based) is `100 * 2 ** (n - 1) * (1 + random())` ms (Ruling 8). Update the `guardedDb` doc comment ("up to 3 times, 100–800 ms apart, about 1.4 s at most").

- [ ] **Step 1: Update/write failing tests:** with randoms `[0, 1, 0]` and 3 failures, a read succeeds on call 4 with waits `[100, 400, 400]`; a read failing 10 times makes 4 calls and throws `unavailable` with `retrySafe: true`; a write is still sent once; a batch of reads retries like a read.
- [ ] **Step 2:** `npx vitest run --project worker worker/test/d1.test.ts` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS. Also grep docs for the old retry wording (`retries reads`, `50-150`) and leave the reference for Task 9.
- [ ] **Step 5:** Commit `feat: D1 reads ride out about a second of overload`.

### Task 8: The Worker's render failure names status and collection

**Files:**
- Modify: `worker/src/site/loader.ts`
- Test: `worker/test/site-render.test.ts` (or `site-serve.test.ts`, wherever `coreLoader` is exercised)

**Interfaces:** `coreLoader(ctx, preview)` unchanged signature. A failure other than `not_found` (lists included) is rethrown as `new Error(\`HTTP ${status} for ${req.collection}${req.kind === "entry" && req.key ? \`/${req.key}\` : ""}: ${err.message}\`, { cause: err })` with `status` = `err.status` for a `FemtoError`, else 500 (Ruling 9).

- [ ] **Step 1: Write failing tests:** a loader whose list read fails with `unavailable(true)` (stub `ctx.db` via `guardedDb` over a fake that throws the overload message, or a ctx whose `db.prepare` throws `new FemtoError("unavailable", ...)`) rejects with message `HTTP 503 for products: The database is busy (Cloudflare D1 is overloaded)` and `cause` is the FemtoError; a missing entry still resolves `null`; an unknown collection on a list still rejects (404 → `HTTP 404 for nope: ...`).
- [ ] **Step 2:** Run it — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS, and `npx vitest run --project worker worker/test/site-*.test.ts worker/test/render-endpoint.test.ts` — PASS.
- [ ] **Step 5:** Commit `fix: a failed server render names the status and the collection`.

### Task 9: Docs, MCP text, guide, CHANGELOG

**Files:**
- Modify: `docs/reference.md` (Fields: new `index` paragraph after `unique`; the `unique` paragraph's index sentence; Workers plan: one line on index row writes; Busy database: the new retry; Upgrade section if it lists what upgrade does), `worker/src/mcp/server.ts` (create_collection field list gets `index?` and one clause; `SITE_NOTES` one line), `worker/test/__snapshots__/mcp-instructions-admin*.txt` (regenerate with `-u` and review the diff: only the new line), `cli/src/commands/guide.ts` (one line in the news guide next to the related-articles list), `CHANGELOG.md`
- Test: `worker/test/mcp.test.ts` snapshots; `cli/test` guide test if it pins text

Content requirements:
- Reference `index` paragraph: what `true` and `{ "sort": "…" }` mean (filter on the field, then that order; the value is the list's `sort=` exactly; only that order or the field alone is served); allowed types and refusals (Ruling 4); max 5 per collection; indexes are shaped for public lists; cost: building writes one row per entry that has the field (all collections with a field of that name), and every later write of such an entry writes one more row per index (Free: 100,000 rows written a day); how to pick: `true` when lists filter on the field in the default order, `sort` when a list filters on it with `sort=`; femtocms keeps statistics (`PRAGMA optimize`) after index changes, batches that create entries, and every deploy/upgrade; a missing index never fails a list. Keep it to one paragraph plus at most 4 bullets.
- SITE_NOTES line: `For a collection that will hold thousands of entries, give the fields its list embeds filter on an index (index: true, or index: {"sort": "<the list's data-sort>"} when the list sorts): it keeps those lists fast and D1 from overloading.`
- CHANGELOG: create `## Unreleased` above `## 0.22.0` with `### Added` (field indexes; statistics) and `### Changed`/`### Fixed` (unique indexes now used by list filters after upgrade; draft lists with statistics; longer read retry; render error message). No `### Action needed` (Ruling 10).

- [ ] **Step 1:** Write the docs and MCP text; run `npx vitest run --project worker worker/test/mcp.test.ts -u`, review `git diff worker/test/__snapshots__` (only the new line and the field list), then run without `-u` — PASS.
- [ ] **Step 2:** `npx vitest run --project node` — PASS (guide tests).
- [ ] **Step 3:** Commit `docs: field indexes in the reference, MCP notes, guide and CHANGELOG`.

### Task 10: Release gate

- [ ] **Step 1:** `npm run build:worker && npm run typecheck && npm test && npm run build > /private/tmp/claude-501/s/072172784103/scratchpad/idx0230-gate.log 2>&1; echo $?` then read the tail: exit 0, all tests pass (about 26 "Network connection lost" lines are noise).
- [ ] **Step 2:** Fix anything red in the task that owns it; commit.
