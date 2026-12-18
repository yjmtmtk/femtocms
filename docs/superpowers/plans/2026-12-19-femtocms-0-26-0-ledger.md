# Ledgers (0.26.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A top-level integer `number` field may declare `balance: { by?, min?, max? }`; every write that changes a group's sum is refused atomically when the group would end outside its range, and `GET /api/<collection>?balance=1` (CLI `entries balance`, MCP `get_balance`) reads the sums, drafts included.

**Architecture:** One new module, `worker/src/core/balance.ts`, owns the ledger: reading the rule from a definition, the line a row contributes, the SQL of group sums, the assertion statement and the refusal error. Writes do no extra read: each write batch (`saveRow`, `saveEntries`, `trashEntry`, entry restore, `updateCollection`) gets one assertion statement after its writes that fails the D1 batch (one transaction) when a touched group ends out of range; only after such a failure are the sums read again to build the 409. The sums come from a covering partial index built by `indexDdl` like field indexes. **No schema migration:** the rule lives in `collections.fields` JSON and the index is DDL that `syncIndexes` (create/update collection, `upgrade`, `deploy`, `dev`) already applies; schema stays 12 and `upgrade-notes.json` gets no entry.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, D1 (SQLite), zod, MCP SDK, commander CLI, vitest with `@cloudflare/vitest-pool-workers`.

**Spec:** `docs/superpowers/specs/2026-12-19-femtocms-ledger-balance-design.md` (binding; read it first, including "Calls made after the builder check").

## Global Constraints

- `balance` sits on a top-level `number` field with `integer: true`. `balance.by` (optional) names a top-level `reference` or `select` field of the same collection, not `multiple`, not the field itself. `balance.min` / `balance.max` are integers, at least one, `min ≤ max`. At most one `balance` field per collection; never in `kind: "single"`. Refusals are `validation_failed` naming the path.
- A line is any entry of the collection not in the trash, whatever its status (draft, published, scheduled, past `unpublishAt`). An empty `qty` counts 0. A line with a `qty` but no `by` value is `validation_failed` on `data.<by>`.
- The end state of a write or batch is checked, not each line in order, by one assertion statement in the same D1 batch as the writes. Touched groups: create, update (new `qty`, or new `by`: old and new group), trash, restore from trash, revision restore. Trashing or restoring a whole collection, emptying the trash and deleting for good check nothing.
- Refusal: `409 conflict`, message `This would take the balance of <field> for <by> "<group>" below <min> (it is <n>)` / `above <max>`; without `by`: `This would take the balance of <field> below <min> (it is <n>)`. `<n>` is the balance before the write. A caller who cannot read the collection gets exactly `No room left for this line`, naming neither group nor balance. A batch refusal names the group and carries `items: [{ index, code: "conflict", message, hint }]` with the index of the first item touching that group.
- Import: every group within range after the import, else `conflict` naming the first group out of range; nothing imported.
- A balance change (added, `min`/`max` moved, `by` changed) that existing lines break: `conflict` naming up to 5 groups and their balances.
- Read: `GET /api/<collection>?balance=1` → `{ items: [{ <by>: <value>, <field>: <sum> }], limit, offset, hasMore }` (+ `nextOffset`), one item per group, ordered by group value; without `by`: `{ items: [{ <field>: <sum> }], … }`. `filter[<by>]=<v>` always answers one item (sum 0 when no lines); `filter[<by>][in]=a,b` answers those groups. Any other list parameter (`sort`, `fields`, `expand`, `html`, `total`, `status`, any other filter or operator) is `bad_request`. Who: anyone who can list the collection.
- No stored running total, no new collection kind, no `sum` for lists, no embed attributes.
- Docs say plainly: keys that write a ledger live on a server, never in a page; any key that reads the ledger also lives on the server.
- Code, comments, docs and CHANGELOG in English. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Full gate before the branch is done: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Review Focus

1. Two lines for the same group in one batch (`[-1, -1]` on a balance of 1) must be judged together, and `[-1, +10]` on 0 passes (end state). Pinned in Task 5 (`two lines for one group in one batch are judged together`, `a batch is judged by its end state`).
2. Many concurrent creates against `min: 0` in the workers pool never end below 0, and concurrent batches neither. Pinned in Task 5 (`20 concurrent lines against a balance of 10 leave it at 0`, `concurrent batches never take a group below 0`).
3. Every trash and restore path re-checks (single trash, `restore_from_trash` of an entry, revision restore); a revision restore onto a trashed line stays `not_found`. Pinned in Task 6.
4. Changing `by` on an existing line checks both the old and the new group. Pinned in Task 4 (`moving a line to another item checks both items`).
5. A submitter on a private ledger learns nothing beyond "no room": no group id, no balance, no hint naming either. Pinned in Task 4 (`a submitter on a private ledger learns nothing beyond no room`).
6. `balance=1` combined with any other list parameter is refused, not ignored. Pinned in Task 3 (`balance=1 refuses every other list parameter`).

## Rulings on points the spec leaves open

- **Renaming the `by` field:** no automatic rewrite. The update must send `balance.by` with the new name together with `renamedFrom`; a `balance.by` naming a field this update renames is `validation_failed` (`"item" is renamed to "product" in this update: set balance.by to "product"`). Removing the `by` field without changing the balance fails the "by names a missing field" rule.
- **Lines with a `qty` but no `by` already stored** when a balance is added or `by` changes: the update is refused with `conflict` naming up to 5 such entries. In an import they are `validation_failed` at `entries[i].data.<by>`.
- **An empty group counts 0** in the check (with `min: 1`, trashing a group's last line is refused). The unfiltered read lists groups that have at least one line with a `qty` (the index is partial on `qty IS NOT NULL`) and a non-null group value.
- **`limit` and `offset` are allowed** with `balance=1` (the answer carries them). `balance=0` is a plain list. MCP `get_balance` takes optional `limit` / `offset` too, for paging.
- **The balance index** does not count toward the 5-index cap.
- **Hints:** below the range: `Nothing is left for <group>.` when the balance is already at or below `min`, else `Only <balance − min> left for <group>.`; when the write removes or lowers a positive line (trashing the opening line): `Lines still use it.`; above: `There is no room above <max> for <group>.` Without `by`, the same without ` for <group>`.
- **Caching:** a keyless `balance=1` answer is cached like a list (`public, max-age=60`); keyed answers are `private, no-store`.
- **CLI** prints the group value as stored (a reference prints its id).
- **Guide:** the reservation variant is `femtocms guide form --reservations`, so each variant stays within the guide's 40-line cap; plain `guide form` is reframed server-first.

---

### Task 1: The `balance` field option

**Files:**
- Modify: `worker/src/core/types.ts` (`FieldDef.balance`), `worker/src/core/collection-def.ts` (zod `fieldSchema`, `checkFields`, `parseCollectionInput`)
- Test: `worker/test/collections.test.ts` (new `describe("balance")`)

**Interfaces:**
- Produces: `FieldDef.balance?: { by?: string; min?: number; max?: number }`, stored as given and returned by `GET /api/collections/<name>`.

- [ ] **Step 1: Write the failing tests** (reuse the `issueAt` pattern of `describe("index")`)

```ts
const qty = (balance: unknown, extra: object = {}) => ({ name: "qty", type: "number", integer: true, balance, ...extra });
const item = { name: "item", type: "reference", collection: "items" };
it("a balance by a reference or select field is accepted and stored as given", async () => {
  await createCollection(admin(), { name: "items", fields: [{ name: "title", type: "text" }] });
  const c = await createCollection(admin(), { name: "stock", fields: [item, qty({ by: "item", min: 0 })] });
  expect(c.fields[1]!.balance).toEqual({ by: "item", min: 0 });
  await createCollection(admin(), { name: "points", fields: [qty({ max: 100 })] }); // no by: one group
  await createCollection(admin(), { name: "seats", fields: [{ name: "kind", type: "select", options: ["a"] }, qty({ by: "kind", min: 0, max: 30 })] });
});
it("refuses a balance that cannot hold", async () => {
  await issueAt([{ name: "qty", type: "text", balance: { min: 0 } }], "fields[0].balance", { message: "balance applies only to number fields" });
  await issueAt([{ name: "qty", type: "number", balance: { min: 0 } }], "fields[0].balance", { message: "balance needs integer: true (sums stay exact)" });
  await issueAt([qty({})], "fields[0].balance", { message: "balance needs min, max or both" });
  await issueAt([qty({ min: 5, max: 1 })], "fields[0].balance.max", { message: "must be at least balance.min (5)" });
  await issueAt([qty({ min: 0.5 })], "fields[0].balance.min");
  await issueAt([qty({ by: "nope", min: 0 })], "fields[0].balance.by", { message: 'There is no field "nope" in this collection' });
  await issueAt([qty({ by: "qty", min: 0 })], "fields[0].balance.by", { message: "balance.by cannot be the balance field itself" });
  const byMessage = "balance.by must name a reference or select field (not multiple)";
  await issueAt([{ name: "t", type: "text" }, qty({ by: "t", min: 0 })], "fields[1].balance.by", { message: byMessage });
  await issueAt([{ ...item, multiple: true }, qty({ by: "item", min: 0 })], "fields[1].balance.by", { message: byMessage });
  await issueAt([qty({ min: 0 }), { name: "b", type: "number", integer: true, balance: { min: 0 } }], "fields[1].balance",
    { message: "Only one field of a collection may have a balance (fields[0] has one)" });
  await issueAt([{ name: "l", type: "list", fields: [qty({ min: 0 })] }], "fields[0].fields[0].balance",
    { message: "balance applies only to top-level fields, not to fields inside a list" });
});
it("a single collection cannot hold a ledger", async () => {
  await expect(createCollection(admin(), { name: "x", kind: "single", fields: [qty({ min: 0 })] }))
    .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "kind", message: "A single collection cannot hold a ledger (fields[0] has a balance)" })] });
});
it("balance.by naming a field this update renames points at the new name", async () => {
  // items, stock as above, then:
  await expect(updateCollection(admin(), "stock", { fields: [{ ...item, name: "product", renamedFrom: "item" }, qty({ by: "item", min: 0 })] }))
    .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "fields[1].balance.by", message: '"item" is renamed to "product" in this update: set balance.by to "product"' })] });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/collections.test.ts` — Expected: FAIL (`balance` is an unrecognized key).

- [ ] **Step 3: Implement.** zod: `balance: z.strictObject({ by: z.string().optional(), min: z.number().int().optional(), max: z.number().int().optional() }).optional()`. In `checkFields`, a `checkBalance(f, at("balance"), nested, top, issues)` beside `checkIndex`, resolving `by` against `top` (a `by` equal to some field's `renamedFrom` gives the rename message). The "only one" and `kind: "single"` rules run in `parseCollectionInput` (create: `value.kind === "single"`; an update's kind is checked in Task 7 on the merged definition).

- [ ] **Step 4: Run** `npx vitest run worker/test/collections.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: the balance option on number fields` (+ trailer)

---

### Task 2: The ledger core and its covering index

**Files:**
- Create: `worker/src/core/balance.ts`
- Modify: `worker/src/core/indexes.ts` (`balanceIndexName`, `INDEX_STATE_SQL`, `indexDdl`)
- Test: `worker/test/balance.test.ts` (new), `worker/test/indexes.test.ts`, `worker/test/query-plans.test.ts`

**Interfaces:**
- Consumes: `FieldDef.balance` (Task 1).
- Produces, in `balance.ts`:
  - `interface Ledger { field: string; by: string | null; min: number | null; max: number | null }`
  - `ledgerOf(fields: FieldDef[]): Ledger | null` — the top-level field with `balance`.
  - `interface Line { group: string | null; amount: number }` (`group` null when the ledger has no `by`)
  - `lineOf(l: Ledger, data: Record<string, unknown> | null): Line | null` — null when `data` is null or holds no number under `l.field`.
  - `interface LineMove { index?: number; before: Line | null; after: Line | null }` (`index`: the batch item)
  - `touchedGroups(moves: LineMove[]): (string | null)[]` — groups whose sum the moves change, in first-touch order, deduped.
  - `groupSumsSql(l: Ledger): string` — rows `{ g, s }`, one per value of the JSON array bound second (first bind: collection id), `s` = 0 for a group with no lines; without `by`, one row `{ g: null, s }` and only the collection id is bound.
  - `ledgerPageSql(l: Ledger, limit: number, offset: number): string` — rows `{ g, s }` of every group with lines, `ORDER BY g`, `LIMIT limit + 1 OFFSET offset` (inlined integers); binds: collection id.
  - `groupSumsStatement(db: D1Database, collectionId: string, l: Ledger, groups: (string | null)[]): D1PreparedStatement`
  - `balanceAssertion(db: D1Database, collectionId: string, l: Ledger, groups: (string | null)[]): D1PreparedStatement` — a SELECT that fails when any of `groups` sums outside `[min, max]` (a missing bound is no bound; an empty group is 0).
  - `wholeLedgerAssertion(db: D1Database, collectionId: string, l: Ledger): D1PreparedStatement` — the same over every group of the collection (Task 7).
  - `BALANCE_MARKER = "ledger_out_of_range"`, `isBalanceFailure(e: unknown): boolean` (the marker in the message or its cause).
- Produces, in `indexes.ts`: `balanceIndexName(field: string, by: string | null): string` = `entries_balance_` + `enc(field)` + (by ? `_0` + `enc(by)` : `""`).

- [ ] **Step 1: Write the failing tests**

```ts
// balance.test.ts
const L: Ledger = { field: "qty", by: "item", min: 0, max: 30 };
it("ledgerOf and lineOf", () => {
  expect(ledgerOf([{ name: "item", type: "reference", collection: "items" }, { name: "qty", type: "number", integer: true, balance: { by: "item", min: 0 } }]))
    .toEqual({ field: "qty", by: "item", min: 0, max: null });
  expect(ledgerOf([{ name: "qty", type: "number" }])).toBeNull();
  expect(lineOf(L, { item: "e_a", qty: -2 })).toEqual({ group: "e_a", amount: -2 });
  expect(lineOf(L, { item: "e_a" })).toBeNull();
  expect(lineOf({ ...L, by: null }, { qty: 3 })).toEqual({ group: null, amount: 3 });
});
it("touchedGroups: a move to another item touches both, an unchanged line none", () => {
  expect(touchedGroups([{ before: { group: "e_a", amount: -1 }, after: { group: "e_b", amount: -1 } }])).toEqual(["e_a", "e_b"]);
  expect(touchedGroups([{ before: { group: "e_a", amount: -1 }, after: { group: "e_a", amount: -1 } }])).toEqual([]);
  expect(touchedGroups([{ before: null, after: { group: "e_b", amount: 1 } }, { before: { group: "e_a", amount: 2 }, after: null }])).toEqual(["e_b", "e_a"]);
});
it("groupSumsStatement sums live lines of one collection; a group without lines is 0", async () => {
  // insert raw rows: e_a: +10 (live), -3 (draft), -5 (deleted_at set); same item in another collection +100
  const { results } = await groupSumsStatement(env.DB, CID, L, ["e_a", "e_none"]).all();
  expect(results).toEqual([{ g: "e_a", s: 7 }, { g: "e_none", s: 0 }]);
});
it("balanceAssertion passes in range and fails with the marker out of range", async () => {
  await expect(balanceAssertion(env.DB, CID, L, ["e_a"]).run()).resolves.toBeTruthy();
  await expect(balanceAssertion(env.DB, CID, { ...L, min: 8 }, ["e_a"]).run()).rejects.toSatisfy(isBalanceFailure);
  await expect(balanceAssertion(env.DB, CID, { ...L, min: 1 }, ["e_none"]).run()).rejects.toSatisfy(isBalanceFailure);
  await expect(wholeLedgerAssertion(env.DB, CID, { ...L, max: 6 }).run()).rejects.toSatisfy(isBalanceFailure);
});
// indexes.test.ts
it("balanceIndexName names the field and its group field, unambiguously", () => {
  expect(balanceIndexName("qty", "item")).toBe("entries_balance_qty_0item");
  expect(balanceIndexName("qty", null)).toBe("entries_balance_qty");
  expect(balanceIndexName("Qty", "item")).not.toBe(balanceIndexName("qty", "item"));
});
it("indexDdl builds the covering index of a balance, and drops it when the balance goes", () => {
  const def = JSON.stringify([{ name: "item", type: "reference", collection: "items" }, { name: "qty", type: "number", integer: true, balance: { by: "item", min: 0 } }]);
  expect(indexDdl([{ k: "f", v: def }])).toEqual([
    "CREATE INDEX IF NOT EXISTS entries_balance_qty_0item ON entries(collection_id, json_extract(data, '$.item'), deleted_at, json_extract(data, '$.qty')) WHERE json_extract(data, '$.qty') IS NOT NULL",
  ]);
  // no by: ON entries(collection_id, deleted_at, json_extract(data, '$.qty')) WHERE json_extract(data, '$.qty') IS NOT NULL
  expect(indexDdl([{ k: "f", v: "[]" }, { k: "i", v: "entries_balance_qty_0item" }])).toEqual(["DROP INDEX IF EXISTS entries_balance_qty_0item"]);
  expect(INDEX_STATE_SQL).toContain("entries_balance_");
});
// query-plans.test.ts
it("the balance check and read are answered from the balance index alone", async () => {
  // create the index from indexDdl for the ledger above
  expect(await planOf(groupSumsSql(L), [CID, JSON.stringify(["e_a"])])).toMatch(/USING COVERING INDEX entries_balance_qty_0item/);
  expect(await planOf(ledgerPageSql(L, 10, 0), [CID])).toMatch(/USING COVERING INDEX entries_balance_qty_0item/);
  expect(await planOf(groupSumsSql({ ...L, by: null }), [CID])).toMatch(/USING COVERING INDEX entries_balance_qty\b/);
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/balance.test.ts worker/test/indexes.test.ts worker/test/query-plans.test.ts` — Expected: FAIL (module missing).

- [ ] **Step 3: Implement.** Every expression reads exactly like the index: `json_extract(<alias>.data, '$.<by>')`, `deleted_at IS NULL`, `json_extract(<alias>.data, '$.<field>') IS NOT NULL` (the partial-index condition) and `COALESCE(SUM(json_extract(…, '$.<field>')), 0)`; field names match `FIELD_NAME_RE`, so they are inlined. Named groups go in as one JSON array (`json_each`), each summed by a correlated subquery. The assertion is `SELECT json_extract('{}', CASE WHEN <some touched group out of range> THEN '$ledger_out_of_range' ELSE '$' END)`: a bad JSON path, whose error text carries the marker and never matches the `malformed JSON` of `assertChanged` or `UNIQUE constraint failed`. `indexDdl` dedupes balance indexes by name like field indexes; `INDEX_STATE_SQL` adds `OR substr(name, 1, 16) = 'entries_balance_'` (the test setup drops what it lists). `MAX_INDEXES` is unchanged.

- [ ] **Step 4: Run** the same command — Expected: PASS.

- [ ] **Step 5: Commit** `feat: ledger sums and their covering index` (+ trailer)

---

### Task 3: Reading the balance (`?balance=1`)

**Files:**
- Create: `worker/test/fixtures/ledger.ts`, `worker/test/ledger-read.test.ts`
- Modify: `worker/src/core/balance.ts` (`parseBalanceQuery`, `readBalance`), `worker/src/core/query.ts` (`KNOWN_PARAMS.list` gains `balance`), `worker/src/http/routes.ts` (`api.get("/:c")`)
- Test: `worker/test/ledger-read.test.ts`; update the hint expectation in `worker/test/http.test.ts:1380`

**Interfaces:**
- Consumes: `ledgerOf`, `groupSumsStatement`, `ledgerPageSql` (Task 2); `getCollection` (role and scope rule), `clampInt`, `DEFAULT_LIMIT`, `limitsOf(ctx.env).list`.
- Produces:
  - `interface BalanceParams { field?: string; groups?: string[]; limit?: number; offset?: number }` (`field`: the filter's name as sent; must equal the ledger's `by`)
  - `interface BalanceResult { items: Record<string, string | number>[]; limit: number; offset: number; hasMore: boolean; nextOffset?: number }`
  - `parseBalanceQuery(query: URLSearchParams): BalanceParams` — takes `balance`, `limit`, `offset`, one `filter[<x>]`, `filter[<x>][eq]` or `filter[<x>][in]` (1–50 values), and ignores names starting with `_`; any other name, operator or second filter field is `bad_request` (`"sort" cannot be used with balance=1`, hint `balance=1 takes only filter[<by field>]=<value>, filter[<by field>][in]=a,b, limit and offset.`).
  - `readBalance(ctx: Ctx, collection: string, params: BalanceParams, pre?: Collection | null): Promise<BalanceResult>` — `getCollection` decides who may read; no balance field: `bad_request` (`Collection "x" has no balance field`); `field` ≠ `by`, or any filter without `by`: `bad_request`.
  - Fixture `worker/test/fixtures/ledger.ts`: `K` (owner key), `api(method, path, opts?: { key?: string | null; body?: unknown }): Promise<Response>` (via `SELF.fetch`), `ledgerSite(opts?: { min?: number; max?: number; public?: boolean; by?: boolean }): Promise<{ a: string; b: string }>` (bootstraps `K`; collection `items` (public, `title`) with items a and b; collection `stock`, `public: opts.public ?? false`, fields `item` (reference items), `qty` (number, integer, `balance: { by: "item" (omitted when by === false), min: opts.min ?? 0, max: opts.max }`), `note` (text)), `line(item: string | null, qty: number, opts?: { key?: string; status?: "draft" | "published" }): Promise<Response>` (POST `/api/stock`), `sumOf(item: string | null): Promise<number>` (raw SQL over live lines: the truth the other tasks compare with), `scopedKey(role: "reader" | "submitter", name: string, collections: string[]): Promise<string>` (submitter keys get `--limit 1000/minute`).

- [ ] **Step 1: Write the failing tests** (`ledger-read.test.ts`)

```ts
it("lists each group's sum, drafts and published counted, trash not", async () => {
  const { a, b } = await ledgerSite();
  await line(a, 10, { status: "published" }); await line(a, -3); await line(b, 4);
  const trashed = (await (await line(a, -5)).json()).id; await api("DELETE", `/api/stock/${trashed}`, { key: K });
  const body = await (await api("GET", "/api/stock?balance=1", { key: K })).json();
  expect(body).toEqual({ items: [{ item: a, qty: 7 }, { item: b, qty: 4 }].sort((x, y) => (x.item < y.item ? -1 : 1)), limit: 10, offset: 0, hasMore: false });
});
it("filter[by] answers one item, 0 without lines; [in] answers each named group", async () => {
  // filter[item]=<b> with no lines → { items: [{ item: b, qty: 0 }], limit: 10, offset: 0, hasMore: false }
  // filter[item][in]=<a>,<b>,e_none → three items ordered by value, e_none at 0
});
it("pages groups with limit and offset", async () => { /* limit=1 → hasMore true, nextOffset 1; offset=1 → the second group */ });
it("a ledger without by answers one item", async () => { /* ledgerSite({ by: false }) → { items: [{ qty: 6 }], … } */ });
it("balance=1 refuses every other list parameter", async () => {
  await ledgerSite();
  for (const q of ["sort=qty", "fields=qty", "expand=item", "html=1", "total=1", "status=all", "filter[note]=x", "filter[item][ne]=x", "filter[item]=x&filter[note]=y"]) {
    const res = await api("GET", `/api/stock?balance=1&${q}`, { key: K });
    expect(res.status, q).toBe(400);
    expect((await res.json()).error.code, q).toBe("bad_request");
  }
  expect((await api("GET", "/api/stock?balance=1&_=123", { key: K })).status).toBe(200);
  expect((await api("GET", "/api/items?balance=1", { key: K })).status).toBe(400); // no balance field
  expect(Array.isArray((await (await api("GET", "/api/stock?balance=0", { key: K })).json()).items)).toBe(true); // a plain list
});
it("who may read: whoever can list the collection", async () => {
  // private ledger: keyless 404, submitter (scope stock) 404, reader scoped to items 404, reader scoped to stock 200 with the draft lines counted
  // public ledger: keyless 200 with Cache-Control "public, max-age=60"; a keyed answer is "private, no-store"
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/ledger-read.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement.** In `api.get("/:c")`: when `onOff(query, "balance")`, answer `withPublicCache(c, ctx, () => readBalance(ctx, name, parseBalanceQuery(query), target.collection))`; otherwise the list as now. With `groups`, `groupSumsStatement` over the deduped groups sorted by value, then `limit` / `offset` applied to that answer; without, `ledgerPageSql` (`limit + 1` rows tell `hasMore`). Each item is `{ [by]: g, [field]: s }`. Update the `list` hint string in `http.test.ts` to include `balance`.

- [ ] **Step 4: Run** `npx vitest run worker/test/ledger-read.test.ts worker/test/http.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: read a ledger's balance with ?balance=1` (+ trailer)

---

### Task 4: The guard on single writes

**Files:**
- Modify: `worker/src/core/balance.ts` (`ledgerIssues`, `ledgerReadable`, `balanceRefusal`), `worker/src/core/write-plan.ts` (`startCreate`, `startEdit`, `startPublish` finish), `worker/src/core/entries.ts` (`saveRow`, `restoreRevision`)
- Test: `worker/test/ledger-writes.test.ts` (new)

**Interfaces:**
- Consumes: Task 2's `ledgerOf`, `lineOf`, `touchedGroups`, `balanceAssertion`, `groupSumsStatement`, `isBalanceFailure`; Task 3's fixture.
- Produces:
  - `ledgerIssues(fields: FieldDef[], data: Record<string, unknown>): Issue[]` — `[{ path: "data.<by>", message: "required on a line of this ledger (it has <field>)", expected: "the <by> this line belongs to" }]` when `data` has a number under the field and no value under `by`; else `[]`.
  - `ledgerReadable(ctx: Ctx, c: Collection): boolean` = `!(roleIn(ctx, c.name) === "public" && !c.public)`.
  - `balanceRefusal(ctx: Ctx, c: { id: string; name: string }, l: Ledger, moves: LineMove[], nameGroups: boolean): Promise<FemtoError>` — reads the touched groups' sums (one statement; the failed batch was rolled back, so they are the balances before the write), computes each end sum as `now − Σ before + Σ after`, and takes the first group out of range by the lowest move index touching it (first-touch order when no index). None out of range (another write moved it meanwhile): `conflict` `The balance changed while this was being saved`, hint `Read the balance again (?balance=1) and retry.` `nameGroups` false: `conflict` `No room left for this line`, hint `Nothing was saved.` Otherwise the message and hint of the Global Constraints and Rulings; when any move has an `index`, `items: [{ index, code: "conflict", message, hint }]`.

- [ ] **Step 1: Write the failing tests** (`ledger-writes.test.ts`)

```ts
it("a line that would take the balance below min is refused, the balance unchanged", async () => {
  const { a } = await ledgerSite();
  await line(a, 1);
  const res = await line(a, -2);
  expect(res.status).toBe(409);
  expect((await res.json()).error).toEqual({
    code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 1)`, hint: `Only 1 left for ${a}.`,
  });
  expect(await sumOf(a)).toBe(1);
  expect((await line(a, -1)).status).toBe(201);
  expect((await (await line(a, -1)).json()).error.hint).toBe(`Nothing is left for ${a}.`);
});
it("above max is refused", async () => { /* ledgerSite({ max: 30 }): +30 ok, +1 → message `... above 30 (it is 30)` */ });
it("draft and published lines both hold room; publishing never fails for room", async () => {
  // +2 published, -2 draft, then publish the draft line → 200; another -1 → 409
});
it("editing qty checks the new end; editing another field of a line never checks", async () => {
  // +5, then L = -5 (sum 0): PATCH L { qty: -6 } → 409 `below 0 (it is 0)`, hint `Nothing is left for <a>.`;
  // PATCH L { note: "x" } → 200 (no group touched, no assertion)
});
it("moving a line to another item checks both items", async () => {
  const { a, b } = await ledgerSite();
  await line(a, 5); const take = (await (await line(a, -5)).json()).id; await line(b, 1);
  const res = await api("PATCH", `/api/stock/${take}`, { key: K, body: { data: { item: b } } }); // a back to 5, b to -4
  expect(res.status).toBe(409);
  expect((await res.json()).error.message).toBe(`This would take the balance of qty for item "${b}" below 0 (it is 1)`);
  expect([await sumOf(a), await sumOf(b)]).toEqual([0, 1]);
});
it("a qty without an item is validation_failed on data.item; clearing the item of such a line too", async () => {
  const res = await line(null, 3);
  expect(res.status).toBe(422);
  expect((await res.json()).error.issues).toEqual([expect.objectContaining({ path: "data.item", message: "required on a line of this ledger (it has qty)" })]);
  // a line with an item and no qty is fine; PATCH data.item null on a line with qty → 422 on data.item
});
it("restoring a revision that takes more than is left is refused", async () => {
  // +5, L = -1; PATCH L { qty: -5 }; PATCH L { qty: -1 } (its revision keeps -5); another line -3 (sum 1);
  // restore the -5 revision → 409 `below 0 (it is 1)`, sum still 1
});
it("a submitter on a private ledger learns nothing beyond no room", async () => {
  const { a } = await ledgerSite(); await line(a, 3);
  const form = await scopedKey("submitter", "form", ["stock"]);
  const res = await line(a, -5, { key: form });
  expect(res.status).toBe(409);
  const text = await res.text();
  expect(JSON.parse(text).error).toEqual({ code: "conflict", message: "No room left for this line", hint: "Nothing was saved." });
  expect(text).not.toContain(a);
  expect(text).not.toMatch(/\b3\b/);
  expect((await env.DB.prepare("SELECT SUM(count) AS n FROM key_counts").first<{ n: number }>())!.n).toBe(1); // counted, as today
});
it("a submitter on a public ledger reads the balance, so it is told the group", async () => { /* ledgerSite({ public: true }) → full message */ });
```

- [ ] **Step 2: Run** `npx vitest run worker/test/ledger-writes.test.ts` — Expected: FAIL (writes pass unchecked).

- [ ] **Step 3: Implement.** `ledgerIssues` joins each `start*` finish after the merged-data issues and before the unique check, and `restoreRevision` with `v.issues`. In `saveRow`, when `ledgerOf(c.fields)` and `touchedGroups` of the one move `{ before: w.row && lineOf(l, storedData(w.row)), after: lineOf(l, w.change.data) }` is not empty, append `balanceAssertion` after the write statements (after the spliced log row; before the presenting lookups and `savedRow`, so the result indexes `saveRow` reads stay as they are). In its `catch`, `isBalanceFailure(e)` → `throw await balanceRefusal(ctx, c, l, moves, ledgerReadable(ctx, c))` before `conflictFrom`.

- [ ] **Step 4: Run** `npx vitest run worker/test/ledger-writes.test.ts worker/test/entries.test.ts worker/test/revisions.test.ts worker/test/submitter.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: refuse a line that takes a balance out of its range` (+ trailer)

---

### Task 5: The guard on batches, and concurrency

**Files:**
- Modify: `worker/src/core/batch.ts` (`saveEntries` round trip 3 and its `catch`)
- Test: `worker/test/ledger-batch.test.ts` (new)

**Interfaces:**
- Consumes: Task 2 and Task 4 (`balanceRefusal` with `LineMove.index` = item index).

- [ ] **Step 1: Write the failing tests**

```ts
const batch = (items: unknown[], key = K) => api("POST", "/api/stock/batch", { key, body: { items } });
const take = (item: string, qty: number, slug: string) => ({ slug, create: true, data: { item, qty } });
it("two lines for one group in one batch are judged together", async () => {
  const { a } = await ledgerSite(); await line(a, 1);
  const res = await batch([take(a, -1, "t1"), take(a, -1, "t2")]);
  expect(res.status).toBe(409);
  const { error } = await res.json();
  expect(error.message).toBe(`This would take the balance of qty for item "${a}" below 0 (it is 1)`);
  expect(error.items).toEqual([expect.objectContaining({ index: 0, code: "conflict" })]);
  expect(await sumOf(a)).toBe(1);
});
it("a batch is judged by its end state", async () => {
  const { a } = await ledgerSite();
  expect((await batch([take(a, -1, "t1"), take(a, 10, "in1")])).status).toBe(200);
  expect(await sumOf(a)).toBe(9);
});
it("the refused group's first touching item is named, other groups untouched", async () => {
  // b fine at index 0, a short at index 1 → items[0].index === 1; nothing saved
});
it("20 concurrent lines against a balance of 10 leave it at 0", async () => {
  const { a } = await ledgerSite(); await line(a, 10);
  const codes = (await Promise.all(Array.from({ length: 20 }, () => line(a, -1)))).map((r) => r.status);
  expect(codes.filter((s) => s === 201)).toHaveLength(10);
  expect(codes.filter((s) => s === 409)).toHaveLength(10);
  expect(await sumOf(a)).toBe(0);
});
it("concurrent batches never take a group below 0", async () => {
  const { a } = await ledgerSite(); await line(a, 10);
  const codes = (await Promise.all([0, 1, 2, 3, 4].map((n) => batch([0, 1, 2].map((i) => take(a, -1, `b${n}-${i}`)))))).map((r) => r.status);
  expect(codes.filter((s) => s === 200)).toHaveLength(3);
  expect(await sumOf(a)).toBe(1);
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/ledger-batch.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement.** In round trip 3, collect a `LineMove` with `index: s.index` for each written (changed) item, and push one `balanceAssertion` over their `touchedGroups` after the write statements and the prune, before `logRows` (logs stay last). In the `catch`, `isBalanceFailure(e)` → `throw await balanceRefusal(ctx, c, l, moves, true)` before `writeFailure`.

- [ ] **Step 4: Run** `npx vitest run worker/test/ledger-batch.test.ts worker/test/batch.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: batches keep every balance in range, judged by their end state` (+ trailer)

---

### Task 6: Trash and restore

**Files:**
- Modify: `worker/src/core/trash.ts` (`trashEntry`: read `data` too; the entry branch of `restoreFromTrash`)
- Test: `worker/test/ledger-trash.test.ts` (new)

**Interfaces:**
- Consumes: Task 2; `balanceRefusal(ctx, { id, name }, l, moves, true)` (only staff trash and restore).

- [ ] **Step 1: Write the failing tests**

```ts
it("trashing the opening line while lines use it is refused", async () => {
  const { a } = await ledgerSite();
  const open = (await (await line(a, 10, { status: "published" })).json()).id; await line(a, -3);
  const res = await api("DELETE", `/api/stock/${open}`, { key: K });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toEqual({ code: "conflict", message: `This would take the balance of qty for item "${a}" below 0 (it is 7)`, hint: "Lines still use it." });
  expect(await sumOf(a)).toBe(7);
});
it("trashing a taking line gives the room back (a cancel)", async () => { /* -3 line trashed → sum back to 10 */ });
it("restoring a taking line from the trash is checked", async () => {
  // +5, L=-5 trashed, then -3 → restore L: 409 `below 0 (it is 2)`; after trashing the -3, restore L → 200
});
it("restoring a revision onto a trashed line stays not_found", async () => {
  // POST /api/stock/<L>/revisions/<r>/restore on a trashed L → 404 not_found (unchanged behavior)
});
it("trashing and restoring the whole collection checks nothing", async () => {
  // DELETE /api/collections/stock, POST /api/trash/<c_id>/restore → 200 both; balance read shows the same sums
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/ledger-trash.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement.** `trashEntry` selects `data` and, for a ledger, appends `balanceAssertion` over the move `{ before: lineOf(l, data), after: null }` at the end of its batch; restore uses `{ before: null, after: lineOf(l, JSON.parse(e.data)) }` with the ledger from `JSON.parse(e.cfields)`. Each `catch`es `isBalanceFailure` into `balanceRefusal`.

- [ ] **Step 4: Run** `npx vitest run worker/test/ledger-trash.test.ts worker/test/trash.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: trash and restore keep every balance in range` (+ trailer)

---

### Task 7: Changing a ledger's definition

**Files:**
- Modify: `worker/src/core/balance.ts` (`ledgerBreaks`, `ledgerBreaksError`), `worker/src/core/collections.ts` (`updateCollection`)
- Test: `worker/test/ledger-definition.test.ts` (new)

**Interfaces:**
- Consumes: `ledgerOf`, `wholeLedgerAssertion`, `isBalanceFailure` (Task 2); `plannedRenames` (existing).
- Produces:
  - `interface LedgerBreaks { groups: { group: string | null; sum: number }[]; orphans: string[] }` (up to 5 each; `orphans`: ids of live lines with a `qty` and no `by`)
  - `ledgerBreaks(db: D1Database, collectionId: string, l: Ledger): Promise<LedgerBreaks>` — one batch of two statements over live lines.
  - `ledgerBreaksError(collection: string, l: Ledger, b: LedgerBreaks): FemtoError` — `conflict`; groups: `The lines already break this balance: item "e_a" is at -2 (below 0), …`, hint `Add lines that bring them back into the range, or change min / max.`; orphans: `Lines have qty but no item: e_x, …`, hint `Set their item (or clear their qty), then add the balance.`

- [ ] **Step 1: Write the failing tests**

```ts
it("adding or tightening a balance that the lines break is refused, naming up to 5 groups", async () => {
  // collection stock2 without balance holds a: +2, -5 and six more items at -1 → adding balance { by: "item", min: 0 } is 409,
  // the message names exactly 5 groups with their sums; nothing saved (the stored fields are unchanged)
  // on a valid ledger (a at 7): min 8 → 409 naming a at 7; max 6 → 409; min 0 → 200
});
it("lines with a qty but no item block adding the balance", async () => { /* → 409 message starts "Lines have qty but no item:" */ });
it("renaming the by field moves the groups with it", async () => {
  // PATCH fields [{ ...item, name: "product", renamedFrom: "item" }, qty with balance.by "product"] → 200;
  // ?balance=1 answers { product: a, qty: 7 }; index entries_balance_qty_0product exists, _0item is gone
});
it("removing the by field without changing the balance is refused", async () => {
  // fields without item, qty still by "item" → 422 at fields[0].balance.by `There is no field "item" in this collection`
});
it("a ledger cannot become a single collection", async () => {
  // PATCH { kind: "single" } with one line → 422 path "kind" "A single collection cannot hold a ledger (fields[1] has a balance)"
});
it("a line written between the check and the save cannot slip through", async () => {
  // holdWrite on the save batch (match /UPDATE collections SET/), write a -9 line meanwhile, release → 409 from the assertion
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/ledger-definition.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement.** In `updateCollection`: the merged kind `single` with `ledgerOf(next.fields)` is `validation_failed` at `kind`. When the new ledger differs from the current one (field, `by`, `min`, `max`, comparing names through `renames`), run `ledgerBreaks` with the names as stored now (a renamed `by` or field read under its old name) and throw `ledgerBreaksError` when it finds anything. Add `wholeLedgerAssertion` (new names) after the rename moves in the save batch; on `isBalanceFailure`, run `ledgerBreaks` again and throw its error (or `changedWhileSaving()` when it finds nothing). Removing the balance is always allowed; `syncIndexes` drops its index.

- [ ] **Step 4: Run** `npx vitest run worker/test/ledger-definition.test.ts worker/test/collections.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: a balance change must fit the lines already written` (+ trailer)

---

### Task 8: Import checks the end state

**Files:**
- Modify: `worker/src/core/transfer.ts` (`planImport`)
- Test: `worker/test/transfer.test.ts` (new `describe("ledgers")` inside `importData`)

**Interfaces:**
- Consumes: `ledgerOf`, `lineOf`, `ledgerIssues` (Tasks 2, 4).

- [ ] **Step 1: Write the failing tests**

```ts
it("a ledger round-trips through export and import with the same balances", async () => { /* ledgerSite, lines, exportData → reset → importData → sums equal */ });
it("an import whose lines take a group out of range is refused, nothing written", async () => {
  // dump: stock ledger (min 0), item e_a: +1, -3
  const before = await snapshot();
  await expect(importData(admin(), { data: dump })).rejects.toMatchObject({
    code: "conflict", message: 'Import refused: the balance of qty for item "e_aaaaaaaaaaa1" in stock would be -2 (below 0). Nothing was imported',
  });
  expect(await snapshot()).toEqual(before);
});
it("a line with qty and no item is an import issue", async () => { /* issuesOf(...) contains "entries[1].data.item" */ });
```

- [ ] **Step 2: Run** `npx vitest run worker/test/transfer.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement.** In `planImport`, after the unique values: `ledgerIssues` per imported line of a ledger collection, pushed at `entries[i].data.<by>`; then, after `if (issues.length) throw invalid(…)`, sum the lines per collection and group in memory (the site is empty, so the file is the whole ledger) and throw `conflict` for the first group, in file order, out of range (hint `Fix the lines of that group in the file, or the collection's balance, and import again.`). `importData`'s existing `catch` removes the uploaded files.

- [ ] **Step 4: Run** `npx vitest run worker/test/transfer.test.ts worker/test/round-trips.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: import refuses lines that break a balance` (+ trailer)

---

### Task 9: CLI `entries balance`

**Files:**
- Modify: `cli/src/commands/content.ts` (`entriesBalance`, `balanceText`, wiring in `registerContent`)
- Test: `cli/test/commands.test.ts` (new `describe("entries balance")`)

**Interfaces:**
- Produces:
  - `interface EntriesBalanceOpts { limit?: string | number; offset?: string | number }`
  - `entriesBalance(client: FemtoClient, collection: string, value: string | undefined, opts: EntriesBalanceOpts): Promise<unknown>` — without `value`: `GET /api/<c>?balance=1[&limit][&offset]`. With `value`: `GET /api/collections/<c>` first; no balance field → `Error('Collection "<c>" has no balance field')`; a balance without `by` → `Error('Collection "<c>" has one balance for all its lines: leave out the value')`; then `GET /api/<c>?balance=1&filter[<by>]=<value>`.
  - `balanceText(result: unknown): string` — a table whose columns are the item keys in order (`item`, `qty`), values as stored, `(no lines)` when empty, `More: --offset <n>` when `hasMore`.
  - Command: `femtocms entries balance <collection> [value]` with `--limit <n>`, `--offset <n>`; `--json` prints the HTTP answer.

- [ ] **Step 1: Write the failing tests**

```ts
it("asks for every group, or reads the by field and asks for one", async () => {
  const r = recorder({ "GET /api/stock": { items: [], limit: 10, offset: 0, hasMore: false },
    "GET /api/collections/stock": { name: "stock", fields: [{ name: "item", type: "reference" }, { name: "qty", type: "number", integer: true, balance: { by: "item", min: 0 } }] } });
  await entriesBalance(r.client, "stock", undefined, { limit: "5" });
  expect(Object.fromEntries(new URLSearchParams(r.calls[0]!.search))).toEqual({ balance: "1", limit: "5" });
  await entriesBalance(r.client, "stock", "e_a", {});
  expect(r.calls[1]).toMatchObject({ method: "GET", path: "/api/collections/stock" });
  expect(Object.fromEntries(new URLSearchParams(r.calls[2]!.search))).toEqual({ balance: "1", "filter[item]": "e_a" });
});
it("a value for a collection without a balance, or without by, is an error", async () => { /* the two Error texts above */ });
it("prints a table of groups", () => {
  expect(balanceText({ items: [{ item: "e_a", qty: 7 }], hasMore: true, nextOffset: 10 })).toMatch(/item\s+qty\ne_a\s+7\nMore: --offset 10$/);
  expect(balanceText({ items: [], hasMore: false })).toBe("(no lines)");
});
```

- [ ] **Step 2: Run** `npx vitest run cli/test/commands.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** (reuse `humanList` for the table).
- [ ] **Step 4: Run** `npx vitest run cli/test/commands.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: femtocms entries balance` (+ trailer)

---

### Task 10: MCP `get_balance` and the ledger notes

**Files:**
- Modify: `worker/src/mcp/server.ts` (`get_balance` in `registerEntryTools`; `COMMON_NOTES`; descriptions of `create_entry`, `save_entries`, `create_collection`)
- Test: `worker/test/mcp.test.ts` (tool lists at ~106 and ~646–665 gain `get_balance`; snapshots in `worker/test/__snapshots__/mcp-instructions-*.txt`)

**Interfaces:**
- Consumes: `readBalance` (Task 3).
- Produces: tool `get_balance { collection: string, by?: string, limit?: integer, offset?: integer }` for every MCP role, `READ` annotation; calls `readBalance(ctx, collection, { groups: by === undefined ? undefined : [by], limit, offset })`.

- [ ] **Step 1: Write the failing tests**

```ts
it("get_balance reads a ledger's sums, drafts included, for every staff role", async () => {
  // ledger via HTTP with K: a +10 published, -3 draft; contributor client: call("get_balance", { collection: "stock", by: a })
  expect(result.structuredContent).toEqual({ items: [{ item: a, qty: 7 }], limit: 10, offset: 0, hasMore: false });
  expect(tool("get_balance").annotations?.readOnlyHint).toBe(true);
});
it("descriptions name the ledger refusal", async () => {
  expect(tool("create_entry").description).toContain("409");
  expect(tool("save_entries").description).toContain("balance");
  expect(tool("create_collection").description).toContain("balance");
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/mcp.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement.** One `COMMON_NOTES` paragraph: a ledger is a collection whose number field has `balance` (get_collection shows it); each entry is a line (positive adds, negative takes), `get_balance` reads the sums (drafts count: a draft is a provisional booking, publishing confirms it, `delete_entry` cancels it), and a line that would take a sum out of its range is `409 conflict`: tell the person (sold out, full) and never change the amount to make it pass. `create_entry` and `save_entries` descriptions mention the 409 for a ledger line; `create_collection` adds `balance?` to the field shape and one sentence (`balance: { by?, min?, max? }` on an integer number field keeps the sum per value of `by` within range).

- [ ] **Step 4: Run** `npx vitest run worker/test/mcp.test.ts -u`, read the snapshot diff (only the new paragraph), then `npx vitest run worker/test/mcp.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: MCP get_balance and ledger notes` (+ trailer)

---

### Task 11: `femtocms guide form`: server-first, and the reservation variant

**Files:**
- Modify: `cli/src/commands/guide.ts` (`formGuide`, new `reservationsGuide`, `EVENTS_DEFINITION`, `RESERVATIONS_DEFINITION`, `guideText`, `registerGuide`)
- Test: `cli/test/guide.test.ts`

**Interfaces:**
- Produces:
  - `EVENTS_DEFINITION` (`events`, public, fields `title` text required, `date` datetime).
  - `RESERVATIONS_DEFINITION` (`reservations`, `public: false`, fields `event` (reference events), `seats` (number, `integer: true`, `balance: { by: "event", min: 0 }`, description saying positive opens seats, negative books them), `name` text maxLength 100, `email` text maxLength 200).
  - `guideText(topic: string, site: GuideSite, opts?: { reservations?: boolean }): string` — `reservations` with a topic other than `form` throws `--reservations works with guide form only`.
  - `femtocms guide form --reservations`.

- [ ] **Step 1: Write the failing tests** (update the existing form tests whose texts change)

```ts
it("form: the site's server posts with the key; a page key is the exception", () => {
  const text = guideText("form", LOCAL);
  expect(text).toContain(`fetch("${SITE}/api/inquiries"`);
  expect(text).toContain("FEMTOCMS_FORM_KEY");                 // read from the server's environment
  expect(text).toMatch(/on the site's server/);
  expect(text).toMatch(/Retry-After/);                          // a server can read it
  expect(text).toMatch(/201.*422.*429/s);
  expect(text).toContain("femtocms guide form --reservations");
});
it("reservations: an events collection and a ledger, done the server way", () => {
  const text = guideText("form", LOCAL, { reservations: true });
  const defs = text.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l));
  expect(defs).toEqual([EVENTS_DEFINITION, RESERVATIONS_DEFINITION]);
  for (const d of defs) expect(() => parseCollectionInput(d, "create")).not.toThrow();
  expect(RESERVATIONS_DEFINITION.fields.find((f) => f.name === "seats")).toMatchObject({ integer: true, balance: { by: "event", min: 0 } });
  expect(text).toMatch(/seats: -n/);                            // bookings are negative lines
  expect(text).toMatch(/n >= 1 && n <= 4/);                     // the server's own rule
  expect(text).toContain("res.status === 409");                // full
  expect(text).toContain("/api/reservations?balance=1&filter[event]=");
  expect(text).toMatch(/--role submitter --collections reservations/);
  expect(text).toMatch(/--role reader --collections reservations/);
  expect(text).toMatch(/never in a page/);
  expect(text).toContain("entries publish reservations");      // confirm (本予約)
  expect(text).toContain("entries delete reservations");       // cancel
  expect(text).toContain("entries balance reservations");
});
it("every variant fits in 40 lines and carries --local when needed", () => { /* LOCAL, DEFAULT, ELSEWHERE × { reservations: false, true } */ });
it("--reservations with another topic is an error", () => {
  expect(() => guideText("news", LOCAL, { reservations: true })).toThrow("--reservations works with guide form only");
});
```

- [ ] **Step 2: Run** `npx vitest run cli/test/guide.test.ts` — Expected: FAIL.

- [ ] **Step 3: Write the guides.** Plain form: the page posts to the site's own server (its Worker, PHP, a Node route), which posts to femtocms with the key from its environment and answers the visitor; one line keeps the old way as the exception (a submitter key can only add drafts, so a page with no server may hold it). Reservations: create both collections; an opening line `+capacity` per event written by staff (`entries create reservations --data '{"event":"<id>","seats":30}' --publish`); two users scoped to `reservations`, a submitter for the server's writes (`--limit 60/minute --limit 2000/day`) and a reader for its balance reads, both keys on the server, never in a page (the reader sees confirmed bookings with names); the server snippet (party size 1–4, `seats: -n`, 409 → "full", the balance GET for "seats left"); staff confirm with `entries publish`, cancel with `entries delete`, check with `entries balance reservations <event id>`; reference link to "Ledgers".

- [ ] **Step 4: Run** `npx vitest run cli/test/guide.test.ts` — Expected: PASS.

- [ ] **Step 5: Commit** `feat: guide form goes server-first and gains a reservation ledger` (+ trailer)

---

### Task 12: Reference and changelog

**Files:**
- Modify: `docs/reference.md`, `CHANGELOG.md`
- Test: none of its own (the full gate).

- [ ] **Step 1: reference.md.** Fields: `balance` in the "optionally" sentence and the `number` row's options (`min`, `max`, `integer`, `balance`), one paragraph pointing to Ledgers; the "Changing the schema" sentence notes that a `balance` change *is* checked against existing lines. New `### Ledgers` under Concepts (after Revisions): why (read → compute → write loses sales under concurrency); the definition and its refusals; what a line is (any status, trash excluded, empty counts 0, `by` required with a qty); the check (every path that changes a sum, the end state in one transaction, 409 shapes, the submitter's `No room left for this line`, batch `items[].index`, collection trash/restore and emptying the trash check nothing); the reading of status: draft = provisional booking (仮予約; a submitter makes exactly that), published = confirmed (本予約; `publishedAt` is when, the activity log who), trash = cancel; both hold seats, so confirming never fails; "published" in a non-public collection shows visitors nothing; the read (`?balance=1`, `filter[<by>]`, `[in]`, sum 0, limit/offset, every other parameter `400`, who may read, cached 60 s for visitors); cost (each check and read visits every line of the group in its index: fine for thousands of lines per group); definition changes (refused when lines break them, up to 5 groups named; renaming `by` with `renamedFrom` plus `balance.by`); import (refused when a group ends out of range); **where the keys live**: the writing key on a server that checks each line (a page key could send `+100` or `-50`), and any key that reads the ledger on the server too, which shows the visitor only the balance. HTTP API: a `balance=1` bullet; the "Never put a key in browser code" bullet adds "never a key that writes a ledger". CLI table: `entries balance <collection> [value]`. MCP table: `get_balance`. Export and import: the end-state refusal. Security notes and Submitter: a submitter key in a page is for a plain form, never for a ledger.
- [ ] **Step 2: CHANGELOG.md** `## 0.26.0 (unreleased)` with a lead paragraph (the 20-buyers experiment, the ledger answer), `### Added` (the `balance` option and its index; the check on every write path; `?balance=1`, `entries balance`, `get_balance`; `guide form --reservations`), `### Changed` (`guide form` is server-first), `### Decisions` (the spec's "Calls made after the builder check" and this plan's Rulings, one line each), and "No migration: the schema stays version 12."
- [ ] **Step 3: Run** `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: all pass.
- [ ] **Step 4: Commit** `docs: ledgers in the reference and changelog` (+ trailer)

---

### Task 13: Version 0.26.0

**Files:**
- Modify: `package.json` (`"version": "0.26.0"`), `package-lock.json` lines 3 and 9, `cli/test/deploy.test.ts:1423-1425` (`is version 0.26.0`, `toBe("0.26.0")`)

- [ ] **Step 1: Edit** the four places; nothing else carries the version (`worker/src/version.ts` reads `package.json`).
- [ ] **Step 2: Run** `npx vitest run cli/test/deploy.test.ts`, then the full gate `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: all pass.
- [ ] **Step 3: Commit** `chore: release 0.26.0` (+ trailer). Do not tag or push: the owner pushes `v0.26.0`.
