# Stats (0.27.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `GET /api/<collection>?stats=<field>[,<field>…]` (CLI `entries stats`, MCP `get_stats`) answers `{ entries, stats: { <field>: { count, sum, avg, min, max } } }` for the entries a list with the same `filter` and `status` would match, in one SQL statement.

**Architecture:** The list's WHERE (visibility, status, filters, the field-index pin) moves out of `buildListQuery` into an exported `listWhere` in `worker/src/core/query.ts`, which both the list and the new stats read use. A new module `worker/src/core/stats.ts` owns the stats read: parsing the query, checking the asked fields against the collection, the one aggregate statement, and shaping the answer. The route, CLI and MCP are thin callers, following `?balance=1` (0.26.0: commits 5acd018, d669ba3, b5ff98d). No schema change, no new index.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, D1 (SQLite), zod, MCP SDK, commander CLI, vitest with `@cloudflare/vitest-pool-workers`.

**Spec:** `docs/superpowers/specs/2026-12-19-femtocms-stats-design.md` (binding; read it first).

## Global Constraints

- `stats=<field>[,<field>…]`: 1 to 10 distinct top-level fields of type `number`. Refused with `400 bad_request`, naming the field and saying what to do: an unknown name, a field of another type, a duplicate, more than 10, an empty value.
- Answer: `{ entries, stats: { <field>: { count, sum, avg, min, max } } }`. `entries` is the count `total=1` gives. `count`: matched entries whose value is a JSON number (`json_type` is `integer` or `real`); text, booleans and empty values do not count. `sum` is `0`, and `avg`, `min`, `max` are `null`, when `count` is 0. `avg = sum / count`.
- Allowed with `stats`: `filter[...]` (every operator a list takes) and `status`. Every other list parameter (`limit`, `offset`, `sort`, `fields`, `expand`, `total`, `html`, `balance`) is `400 bad_request` naming it. Names starting with `_` are skipped.
- Visibility and roles exactly the list's: a visitor sees only public collections and published, live entries; a scoped key only its collections; `status` works as on the list for whoever may use it.
- Caching: keyless answers `public, max-age=60` (with `ETag`), keyed answers `private, no-store` (`withPublicCache`).
- A `single` collection: `bad_request`.
- CLI: `femtocms entries stats <collection> <field>[,<field>…] [--filter <expr>…] [--status <s>]`; table `field count sum avg min max`, then `entries: <n>`; `--json` prints the HTTP answer.
- MCP: `get_stats { collection, fields: string[], filter?, status? }`, every staff role, `READ` annotation; `filter` the shape `list_entries` takes.
- Non-goals: grouping, stats of dates/text/booleans, `data-*` in pages, nested `list` fields. No expression language.
- Code, comments, docs and CHANGELOG in English. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Full gate before the branch is done: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Review Focus

1. **Old data in a number field** (a value stored as text `"4"` from before the field was a number, a boolean, a missing value): it must not count and must not bend `sum`, `min` or `max` (SQLite compares text above every number). Pinned in Task 1 (`only JSON numbers count`).
2. **An integer sum past SQLite's 64-bit integers** (two values of `9e18`): `SUM()` would fail the statement with "integer overflow" (a 500); the answer must still come. Pinned in Task 1 (`a sum past 64-bit integers is still answered`).
3. **A visitor, a submitter or an out-of-scope key asking a private collection, or asking `status=all`/`draft`:** 404 on the private collection; on a public one only published, live entries (scheduled and expired left out), exactly as the list. Pinned in Task 2 (`visibility is the list's`).
4. **`stats` together with `balance` (either value), a repeated `stats`, or any stray list parameter:** `400` naming it, never ignored, whichever comes first in the URL. Pinned in Task 2 (`every other list parameter is refused, naming it`).
5. **A hand-typed field list** (`stats=amount, qty`, a trailing comma, `stats=createdAt`): spaces and empty items are trimmed like every comma list; a built-in name is not a number field and is refused. Pinned in Task 1 (`refuses fields it cannot add up`) and Task 2 (`trims the field list`).

## Rulings on points the spec leaves open

- **`TOTAL()`, not `SUM()`.** `TOTAL` never fails on integer overflow (it goes on in floating point), returns `0.0` when nothing counts, and adds integers exactly within 64 bits. JSON numbers make `452000.0` and `452000` the same.
- **`avg` is computed in the Worker** as `sum / count` (`null` when `count` is 0), so it is exactly the spec's definition.
- **One statement** answers `entries` and every field (`COUNT(*)` next to the field aggregates).
- **The field-index pin applies to stats too.** A stats read whose filter has `=` on a field with `index` or `unique` (not with `status` `draft`/`pending`) pins the visibility terms, as the list does, so the field's index narrows the rows. Without an order there is no "served order" condition.
- **Which read answers:** any `stats` name in the query (even empty) selects the stats read, before the `balance` check. So `balance` with `stats` is refused by the stats parser (`"balance" cannot be used with stats`), whatever its value. A repeated `stats` is refused.
- **`status` for a visitor, reader or submitter** is read as `published`, as on the list (not refused).
- **The answer keeps the fields in the order asked.** Checks run in this order: single collection, empty, more than 10, then each name in order (duplicate, unknown, not a number).
- **Error texts:** see Task 1 and Task 2; the field hint lists the collection's number fields (`This collection's number fields: amount, qty.`, or `This collection has no number field.`).
- **MCP instructions (`COMMON_NOTES`) do not change;** the `get_stats` description carries the guidance. The instruction snapshots stay as they are.
- **CLI:** the field list goes to the server as typed (the server checks it); `null` cells print `-`.
- **Reference:** a `### Stats` part under Concepts right after Ledgers, plus a `stats=` bullet in HTTP API.

---

### Task 1: The shared WHERE and the stats read

**Files:**
- Modify: `worker/src/core/query.ts` (new `listWhere`; `pinsFieldIndex` takes an optional order; `buildListQuery` uses `listWhere`; export `OrderKey`)
- Create: `worker/src/core/stats.ts`, `worker/test/fixtures/stats.ts`, `worker/test/stats.test.ts`
- Test: `worker/test/query.test.ts` (new `describe("listWhere")`), `worker/test/stats.test.ts` (`describe("readStats")`), `worker/test/indexes.test.ts` (one case in `describe("field indexes in D1")`)

**Interfaces:**
- Produces (query.ts):
  - `listWhere(collection: Collection, params: Pick<ListParams, "filter" | "status">, role: Role, now: string, order?: OrderKey[]): { whereSql: string; binds: unknown[]; status: ListStatus }` — the requested status (staff: `params.status ?? "published"`, else `published`), the pin (`pinsFieldIndex`), `visibleWhere`, `filterClauses`, and the `Too many filter conditions` check, joined with `" AND "`. `buildListQuery` calls it with its order keys; its output does not change.
  - `pinsFieldIndex(collection, filter, status, keys?: OrderKey[])`: with `keys` undefined, an `eq` on a field with `index` pins (outside `draft`/`pending`) without the served-order test; `unique` pins as now.
- Produces (stats.ts):
  - `const MAX_STATS_FIELDS = 10`
  - `interface StatsParams { fields: string[]; filter?: ListParams["filter"]; status?: ListStatus }`
  - `interface FieldStats { count: number; sum: number; avg: number | null; min: number | null; max: number | null }`
  - `interface StatsResult { entries: number; stats: Record<string, FieldStats> }`
  - `statsSql(fields: string[], whereSql: string): string` — `SELECT COUNT(*) AS entries, COUNT(v) AS c<i>, TOTAL(v) AS s<i>, MIN(v) AS lo<i>, MAX(v) AS hi<i>, … FROM entries WHERE <whereSql>`, where `v` for field `f` is `CASE WHEN json_type(data, '$.<f>') IN ('integer', 'real') THEN json_extract(data, '$.<f>') END`. Aliases are by position, so names never become identifiers; callers pass only names that are fields (FIELD_NAME_RE).
  - `readStats(ctx: Ctx, collection: string, params: StatsParams, pre?: Collection | null): Promise<StatsResult>` — `getCollection(ctx, collection, pre)` decides who may read; role `roleIn(ctx, def.name)`; `limitsOf` not involved.
- Fixture `worker/test/fixtures/stats.ts`: `salesSite(opts?: { public?: boolean }): Promise<Record<"s1" | "s2" | "s3" | "s4" | "s5" | "s6", string>>` — bootstraps `K` (from `fixtures/ledger.ts`, which also gives `api` and `scopedKey`), creates `sales` (`public: opts.public ?? true`; fields `title` text, `amount` number, `qty` number, `day` datetime), a `single` collection `about` (`title`), and these entries (ids returned):

  | slug | status | amount | qty | day |
  |---|---|---|---|---|
  | s1 | published | 500 | 1 | 2026-12-01T00:00:00Z |
  | s2 | published | 28000 | 9 | 2026-12-05T00:00:00Z |
  | s3 | published | 1500.5 | (none) | 2026-12-10T00:00:00Z |
  | s4 | draft | 6999.5 | 2 | 2026-12-02T00:00:00Z |
  | s5 | published | 3000 | `"4"` (text, set by raw SQL `json_set(data, '$.qty', '4')`) | 2026-11-20T00:00:00Z |
  | s6 | published, then trashed | 99999 | 1 | 2026-12-03T00:00:00Z |

  Expected numbers (used by Tasks 1, 2 and 4): `PUBLISHED = { entries: 4, stats: { amount: { count: 4, sum: 33000.5, avg: 8250.125, min: 500, max: 28000 }, qty: { count: 2, sum: 10, avg: 5, min: 1, max: 9 } } }`; `ALL` (status `all`) `= { entries: 5, stats: { amount: { count: 5, sum: 40000, avg: 8000, min: 500, max: 28000 }, qty: { count: 3, sum: 12, avg: 4, min: 1, max: 9 } } }`. Export both from the fixture.

- [ ] **Step 1: Write the failing tests**

```ts
// query.test.ts — c: { id: CID, fields: [{ name: "group", type: "text", index: true }, { name: "code", type: "text" }], … }
describe("listWhere", () => {
  it("pins the visibility terms for an = on an indexed field, with no order", () => {
    expect(listWhere(c, { filter: { group: "g7" } }, "public", NOW)).toEqual({
      whereSql: "collection_id = ? AND +deleted_at IS NULL AND +status = ? AND published_at <= ? AND (unpublish_at IS NULL OR unpublish_at > ?) AND json_extract(data, '$.group') = ?",
      binds: [CID, "published", NOW, NOW, "g7"], status: "published",
    });
    expect(listWhere(c, { filter: { code: "k" } }, "public", NOW).whereSql).not.toContain("+");
    expect(listWhere(c, { status: "draft", filter: { group: "g7" } }, "admin", NOW)).toEqual({
      whereSql: "collection_id = ? AND deleted_at IS NULL AND status = ? AND json_extract(data, '$.group') = ?",
      binds: [CID, "draft", "g7"], status: "draft",
    });
    expect(listWhere(c, { status: "all" }, "public", NOW).status).toBe("published");
    expect(() => listWhere(c, { filter: { nope: "x" } }, "public", NOW)).toThrow('Field cannot be used in filter: "nope"');
  });
});

// stats.test.ts — admin = createCtx(env, "https://cms.test", "admin")
describe("readStats", () => {
  it("adds up the published entries by default, and every live entry with status all", async () => {
    await salesSite();
    expect(await readStats(admin(), "sales", { fields: ["amount", "qty"] })).toEqual(PUBLISHED);
    expect(await readStats(admin(), "sales", { fields: ["amount", "qty"], status: "all" })).toEqual(ALL);
    expect(await readStats(admin(), "sales", { fields: ["qty", "amount"] }).then((r) => Object.keys(r.stats))).toEqual(["qty", "amount"]);
  });
  it("only JSON numbers count", async () => { // s3 has no qty, s5's qty is the text "4": neither counts, and "4" is not the max
    const { s1 } = await salesSite();
    await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.qty', json('true')) WHERE id = ?").bind(s1).run();
    expect((await readStats(admin(), "sales", { fields: ["qty"] })).stats.qty).toEqual({ count: 1, sum: 9, avg: 9, min: 9, max: 9 });
  });
  it("filters like a list", async () => {
    await salesSite();
    const filter = { day: { gte: "2026-12-01", lt: "2026-12-06" } };
    expect(await readStats(admin(), "sales", { fields: ["amount", "qty"], filter })).toEqual({ entries: 2, stats: {
      amount: { count: 2, sum: 28500, avg: 14250, min: 500, max: 28000 }, qty: { count: 2, sum: 10, avg: 5, min: 1, max: 9 } } });
    expect(await readStats(admin(), "sales", { fields: ["amount"], filter: { day: { gte: "2030-01-01" } } }))
      .toEqual({ entries: 0, stats: { amount: { count: 0, sum: 0, avg: null, min: null, max: null } } });
    expect(await readStats(admin(), "sales", { fields: ["amount"], status: "draft" }))
      .toEqual({ entries: 1, stats: { amount: { count: 1, sum: 6999.5, avg: 6999.5, min: 6999.5, max: 6999.5 } } });
  });
  it("a sum past 64-bit integers is still answered", async () => {
    // collection "big" with n: number; two published entries of n = 9e18
    expect((await readStats(admin(), "big", { fields: ["n"] })).stats.n).toEqual({ count: 2, sum: 1.8e19, avg: 9e18, min: 9e18, max: 9e18 });
  });
  it("refuses fields it cannot add up", async () => {
    await salesSite();
    const refused = async (fields: string[], message: string, hint?: string) => {
      const e = await readStats(admin(), "sales", { fields }).catch((x) => x);
      expect(e).toMatchObject({ code: "bad_request", message, ...(hint && { hint }) });
    };
    const numbers = "This collection's number fields: amount, qty.";
    await refused([], "stats needs at least one number field", numbers);
    await refused(Array.from({ length: 11 }, () => "amount"), "stats takes at most 10 fields (received 11)", "Ask for the rest in a second read.");
    await refused(["amount", "amount"], '"amount" is named twice in stats', "Name each field once, for example stats=amount,qty.");
    await refused(["nope"], 'There is no field "nope" in sales', numbers);
    await refused(["createdAt"], 'There is no field "createdAt" in sales', numbers);
    await refused(["title"], '"title" is a text field: stats add up number fields only', numbers);
    const single = await readStats(admin(), "about", { fields: ["title"] }).catch((x) => x);
    expect(single).toMatchObject({ code: "bad_request", message: '"about" is a single collection: stats are for lists' });
  });
});

// indexes.test.ts, describe("field indexes in D1")
it("a stats read filtered on an indexed field walks its field index", async () => {
  const c = await fixture();
  const w = listWhere(c, { filter: { group: "g7" } }, "public", NOW);
  const sql = statsSql(["price"], w.whereSql);
  expect(await plan(sql, ...w.binds)).toContain(`USING INDEX ${GROUP_INDEX}`);
  expect((await env.DB.prepare(sql).bind(...w.binds).all()).meta.rows_read).toBeLessThan(50); // the list's bound; 320 rows unpinned
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/query.test.ts worker/test/stats.test.ts worker/test/indexes.test.ts` — Expected: FAIL (`listWhere`, `readStats`, `statsSql` are not exported).

- [ ] **Step 3: Implement** `listWhere` and the optional `keys` of `pinsFieldIndex` in `query.ts`, and `buildListQuery` on top of it. Then `stats.ts`: `readStats` checks the kind and the fields in the order of the Rulings, runs `statsSql` once with `listWhere`'s binds (`.first()`), and maps column `c<i>`/`s<i>`/`lo<i>`/`hi<i>` to the field's `FieldStats` (`avg: count === 0 ? null : sum / count`).

- [ ] **Step 4: Run** `npx vitest run worker/test/query.test.ts worker/test/query-plans.test.ts worker/test/indexes.test.ts worker/test/stats.test.ts` — Expected: PASS (the list's plan tests unchanged).

- [ ] **Step 5: Commit** `feat: the stats read, sharing the list's WHERE` (+ trailer)

---

### Task 2: `?stats=` on the list read

**Files:**
- Modify: `worker/src/core/stats.ts` (`parseStatsQuery`), `worker/src/core/query.ts` (`KNOWN_PARAMS.list` gains `stats`, after `balance`), `worker/src/http/routes.ts` (`api.get("/:c")`)
- Test: `worker/test/stats.test.ts` (`describe("GET ?stats=")`); `worker/test/http.test.ts:1380` (the `list` hint string ends `…, html, balance, stats`)

**Interfaces:**
- Consumes: `readStats`, `salesSite`, `PUBLISHED`, `ALL` (Task 1); `parseListParams`, `csv`; `withPublicCache`.
- Produces: `parseStatsQuery(query: URLSearchParams): StatsParams` — skips names starting with `_`; `stats` (once) → `fields: csv(value)`; `status` and names starting with `filter` go through `parseListParams` (its status and filter-key errors); any other name is `bad_request` `"<name>" cannot be used with stats`, hint `stats takes only filter[<field>]=<value> (with any list operator) and status; names that start with _ are ignored.`; a second `stats` is `bad_request` `stats is given twice`, hint `Name every field in one stats, for example stats=amount,qty.`
- Route: in `api.get("/:c")`, before the balance branch: `if (query(c).has("stats"))` → `const asked = parseStatsQuery(query(c)); return withPublicCache(c, ctx, () => readStats(ctx, name, asked, target.collection));`

- [ ] **Step 1: Write the failing tests** (`api`, `K`, `scopedKey` from `fixtures/ledger.ts`)

```ts
describe("GET ?stats=", () => {
  const get = (q: string, key?: string | null) => api("GET", `/api/sales?${q}`, { key });
  it("answers the stats of what the list would match", async () => {
    await salesSite();
    expect(await (await get("stats=amount,qty", K)).json()).toEqual(PUBLISHED);
    expect(await (await get("stats=amount,qty&status=all", K)).json()).toEqual(ALL);
    expect((await (await get("stats=amount&filter[day][gte]=2026-12-01&filter[day][lt]=2026-12-06", K)).json()).entries).toBe(2);
    expect((await get("stats=amount&_=1", K)).status).toBe(200);
  });
  it("trims the field list", async () => {
    await salesSite();
    expect(await (await get("stats=amount,%20qty,", K)).json()).toEqual(PUBLISHED);
  });
  it("every other list parameter is refused, naming it", async () => {
    await salesSite();
    for (const q of ["limit=5", "offset=1", "sort=amount", "fields=amount", "expand=x", "total=1", "html=1", "balance=1", "balance=0", "foo=1"]) {
      const name = q.split("=")[0];
      for (const url of [`stats=amount&${q}`, `${q}&stats=amount`]) {
        const res = await get(url, K);
        expect(res.status, url).toBe(400);
        expect((await res.json()).error, url).toMatchObject({ code: "bad_request", message: `"${name}" cannot be used with stats` });
      }
    }
    for (const [q, message] of [["stats=amount&stats=qty", "stats is given twice"], ["stats=", "stats needs at least one number field"],
      ["stats=amount&status=nope", 'Invalid status (received "nope")'], ["stats=amount&filter[nope]=1", 'Field cannot be used in filter: "nope"']]) {
      const res = await get(q, K);
      expect(res.status, q).toBe(400);
      expect((await res.json()).error.message, q).toBe(message);
    }
    expect((await api("GET", "/api/about?stats=title", { key: K })).status).toBe(400);
  });
  it("visibility is the list's", async () => {
    const { s1 } = await salesSite();
    // s1 becomes scheduled: raw SQL published_at = '2099-01-01T00:00:00.000Z'
    const visitor = await get("stats=amount&status=all");
    expect(visitor.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect((await visitor.json()).entries).toBe(3);                              // s2, s3, s5
    expect((await (await get("stats=amount", K)).json()).entries).toBe(4);       // staff see the scheduled s1
    expect((await get("stats=amount", K)).headers.get("Cache-Control")).toBe("private, no-store");
    const reader = await scopedKey("reader", "rita", ["sales"]);
    expect((await (await get("stats=amount&status=all", reader)).json()).entries).toBe(3);
  });
  it("a private collection is 404 to a visitor, a submitter and a key scoped elsewhere", async () => {
    await salesSite({ public: false });
    expect((await get("stats=amount")).status).toBe(404);
    expect((await get("stats=amount", await scopedKey("submitter", "sam", ["sales"]))).status).toBe(404);
    expect((await get("stats=amount", await scopedKey("reader", "rob", ["about"]))).status).toBe(404);
    expect((await get("stats=amount", await scopedKey("reader", "rita", ["sales"]))).status).toBe(200);
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/stats.test.ts worker/test/http.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `parseStatsQuery`, the route branch and the `KNOWN_PARAMS` entry; update the hint string in `http.test.ts`.
- [ ] **Step 4: Run** `npx vitest run worker/test/stats.test.ts worker/test/http.test.ts worker/test/ledger-read.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: read count, sum, avg, min and max with ?stats=` (+ trailer)

---

### Task 3: CLI `entries stats`

**Files:**
- Modify: `cli/src/commands/content.ts` (`EntriesStatsOpts`, `entriesStats`, `statsText`, wiring in `registerContent` after `entries balance`)
- Test: `cli/test/commands.test.ts` (new `describe("entries stats")`)

**Interfaces:**
- Produces:
  - `interface EntriesStatsOpts { filter?: string[]; status?: string }`
  - `entriesStats(client: FemtoClient, collection: string, fields: string, opts: EntriesStatsOpts): Promise<unknown>` — `GET /api/<c>` with `stats=<fields>` as typed, `status`, and each `--filter` through the existing `filterQuery`.
  - `statsText(result: unknown): string` — `humanList(["field", "count", "sum", "avg", "min", "max"], …)` with `null` as `-`, then `\nentries: <n>`; a result without `stats` falls back to `JSON.stringify(result, null, 2)`.
  - Command `femtocms entries stats <collection> <fields>` with `--filter <k=v>` (repeatable, `collect`) and `--status <status>`; description `Count, sum, average, min and max of number fields over the entries a list would match`.

- [ ] **Step 1: Write the failing tests**

```ts
describe("entries stats", () => {
  it("asks for the fields with the list's filters and status", async () => {
    const r = recorder({ "GET /api/sales": { entries: 0, stats: {} } });
    await entriesStats(r.client, "sales", "amount,qty", { filter: ["day[gte]=2026-12-01", "title=x"], status: "all" });
    expect(Object.fromEntries(new URLSearchParams(r.calls[0]!.search))).toEqual({
      stats: "amount,qty", status: "all", "filter[day][gte]": "2026-12-01", "filter[title]": "x" });
  });
  it("a bad --filter is an error before any request", async () => {
    const r = recorder({});
    await expect(entriesStats(r.client, "sales", "amount", { filter: ["nonsense"] })).rejects.toThrow("--filter has an invalid format");
    expect(r.calls).toEqual([]);
  });
  it("prints one row per field, then the entries", () => {
    expect(statsText({ entries: 3, stats: {
      amount: { count: 2, sum: 30, avg: 15, min: 10, max: 20 }, qty: { count: 0, sum: 0, avg: null, min: null, max: null } } }))
      .toMatch(/^field\s+count\s+sum\s+avg\s+min\s+max\namount\s+2\s+30\s+15\s+10\s+20\nqty\s+0\s+0\s+-\s+-\s+-\nentries: 3$/);
  });
});
```

- [ ] **Step 2: Run** `npx vitest run cli/test/commands.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run cli/test/commands.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: femtocms entries stats` (+ trailer)

---

### Task 4: MCP `get_stats`

**Files:**
- Modify: `worker/src/mcp/server.ts` (`registerEntryTools`: a shared `listFilter` zod schema used by `list_entries` and `get_stats`; the `get_stats` tool after `get_balance`)
- Test: `worker/test/mcp.test.ts` (the tool lists at ~107 and ~653 gain `get_stats`; new `describe("stats over MCP")`)

**Interfaces:**
- Consumes: `readStats` (Task 1), `listParamsFrom` (its filter-name checks), `salesSite`, `PUBLISHED`, `ALL` (Task 1).
- Produces: tool `get_stats { collection, fields: string[], filter?: <list_entries' filter>, status?: "draft" | "published" | "all" | "pending" }`, `READ`, calling `readStats(ctx, collection, { fields, ...listParamsFrom({ filter, status }) })`. Description, in this sense: `Count, sum, average (avg), min and max of number fields over the entries list_entries would match with the same filter and status: { entries, stats: { <field>: { count, sum, avg, min, max } } }. Use it for totals and averages instead of paging through list_entries and adding numbers yourself. count is the entries with a number in that field; when it is 0, sum is 0 and avg, min and max are null. Up to 10 number fields.`

- [ ] **Step 1: Write the failing tests**

```ts
describe("stats over MCP", () => {
  it("get_stats answers what the HTTP read answers, for every staff role", async () => {
    await salesSite();
    for (const client of [await connect(await userKey("contributor", "hanako")), await connect(await userKey("editor", "ed")),
      await connect(await userKey("manager", "mia")), await connect(K)]) {
      const tool = (await client.listTools()).tools.find((t) => t.name === "get_stats")!;
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect((await call(client, "get_stats", { collection: "sales", fields: ["amount", "qty"] })).structuredContent).toEqual(PUBLISHED);
    }
    const all = await call(await connect(K), "get_stats", { collection: "sales", fields: ["amount", "qty"], status: "all" });
    expect(all.structuredContent).toEqual(ALL);
    const filtered = await call(await connect(K), "get_stats", {
      collection: "sales", fields: ["amount"], filter: { day: { gte: "2026-12-01", lt: "2026-12-06" } } });
    expect((filtered.structuredContent as { entries: number }).entries).toBe(2);
  });
  it("get_stats takes the list's filter shape and says when to use it", async () => {
    await salesSite();
    const { tools } = await (await connect(K)).listTools();
    const tool = (n: string) => tools.find((t) => t.name === n)!;
    expect(Object.keys(tool("get_stats").inputSchema.properties!)).toEqual(["collection", "fields", "filter", "status"]);
    expect(tool("get_stats").inputSchema.properties!.filter).toEqual(tool("list_entries").inputSchema.properties!.filter);
    expect(tool("get_stats").description).toMatch(/totals and averages/);
    expect(tool("get_stats").description).toContain("list_entries");
    expect(tool("get_stats").description).toContain("null");
  });
  it("get_stats refuses what the HTTP read refuses", async () => {
    await salesSite();
    for (const args of [{ fields: [] }, { fields: ["title"] }, { fields: ["amount", "amount"] }, { fields: ["amount"], filter: { nope: "1" } }]) {
      expect(errorOf(await call(await connect(K), "get_stats", { collection: "sales", ...args }))).toMatchObject({ code: "bad_request" });
    }
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Move `list_entries`' `filter` schema (with its description) into a `listFilter` constant and use it in both tools. Do not change `COMMON_NOTES`.
- [ ] **Step 4: Run** `npx vitest run worker/test/mcp.test.ts` — Expected: PASS, and `git status` shows no change under `worker/test/__snapshots__/`.
- [ ] **Step 5: Commit** `feat: MCP get_stats` (+ trailer)

---

### Task 5: Reference and changelog

**Files:**
- Modify: `docs/reference.md`, `CHANGELOG.md`
- Test: none of its own (the full gate).

- [ ] **Step 1: reference.md.**
  - New `### Stats` under Concepts, right after Ledgers (before `### Activity log`): why (totals in one read instead of paging), the request and the JSON example from the spec, the field rules and refusals, `entries`, the per-field numbers and their `null`s, only JSON numbers count (text left from before the field was a number does not), what may come with it (`filter[...]`, `status`) and that every other list parameter is `400`, visibility (the list's; `status` as on the list), caching (`public, max-age=60` without a key, `private, no-store` with one), `single` is `400`, number precision (64-bit floats for `avg` and non-integer sums; integer sums exact up to 2^53), **Cost** (one statement reads every matching row, like `total=1`; a field index on a filtered field narrows the rows, the aggregate still visits each; fine for tens of thousands of entries), and the CLI and MCP names.
  - Ledgers: one line after "Reading the balance" bullets: `?balance=1` always counts drafts and groups by `by`; `?stats=` follows `status` and does not group (link to Stats).
  - HTTP API: `stats` in the list-parameter sentence's list of names, and a bullet after the `balance=1` bullet: `stats=<field>[,<field>…]` reads count, sum, avg, min and max instead of entries (link to Stats); only `filter[...]` and `status` come with it.
  - CLI table, after `entries balance`: `entries stats <collection> <field>[,<field>…] [--filter <k=v>]... [--status <s>]` — a table `field count sum avg min max` and `entries: <n>`; `--json` gives the HTTP answer.
  - MCP table, Entries row: `get_stats` (`collection`, `fields`, `filter?`, `status?`: totals and averages of number fields, see Stats).
- [ ] **Step 2: CHANGELOG.md** `## 0.27.0` (no date) above 0.26.0: a lead paragraph (an AI asked for a total read every entry and added them up; now the database answers in one statement), `### Added` (the `stats=` read; `entries stats`; `get_stats`), `### Decisions` (this plan's Rulings, one line each: `TOTAL` so an overflow never fails the read, avg in the Worker, stats pin a field index, `stats` with `balance` refused, `status` as on the list, fields in the order asked, `COMMON_NOTES` unchanged), and "No migration: the schema stays version 12."
- [ ] **Step 3: Run** `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: all pass.
- [ ] **Step 4: Commit** `docs: stats in the reference and changelog` (+ trailer)

---

### Task 6: Version 0.27.0

**Files:**
- Modify: `package.json` (`"version": "0.27.0"`), `package-lock.json` lines 3 and 9, `cli/test/deploy.test.ts:1423-1425` (`is version 0.27.0`, `toBe("0.27.0")`)

- [ ] **Step 1: Edit** the four places; nothing else carries the version (`worker/src/version.ts` reads `package.json`). The CHANGELOG heading stays `## 0.27.0` without a date.
- [ ] **Step 2: Run** `npx vitest run cli/test/deploy.test.ts`, then `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: all pass.
- [ ] **Step 3: Commit** `chore: release 0.27.0` (+ trailer). Do not tag or push: the owner pushes `v0.27.0`.
