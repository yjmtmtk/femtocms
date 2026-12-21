# femtocms 0.38.0: activity `after` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `after=<row id>` on the activity log (HTTP, CLI, MCP) returns the rows after that id that the caller may read, oldest first, from a bounded window, with `nextAfter`/`hasMore` so polling is exact and cheap.

**Architecture:** `listActivity` keeps building its visibility terms exactly as today; in after mode it reads them as a per-row walk (the code path a `target` filter already takes for tables without `"*"`) over a window subquery `(SELECT * FROM activity WHERE id > ?after ORDER BY id LIMIT ?W)`, and an edge statement in the same D1 batch says where the window ended and whether rows lie past it. No schema change.

**Tech Stack:** TypeScript, Hono, D1 (SQLite), MCP SDK + zod, commander CLI, vitest with @cloudflare/vitest-pool-workers.

**Spec:** `docs/superpowers/specs/2026-12-22-femtocms-activity-after-design.md` (binding). Read it before your task.

## Global Constraints

- Worktree `/Users/tomotakayajima/Desktop/yjm/git/femtocms/.worktrees/after0380`, branch `after0380`. Never push, deploy, run real Cloudflare, use CLI profiles, or `git stash`.
- No database version change, no new index, no new table. If you believe one is needed, stop and report.
- `after`: a non-negative safe integer. Anything else (negative, fraction, text, empty, `" 5"`, above `Number.MAX_SAFE_INTEGER`) is refused `400` with code `bad_request` (the code every refused query value uses here; `validation_failed` is 422), never ignored.
- `after` with `offset` (any value, `0` included) is refused `400 bad_request`; the hint says: `after continues from nextAfter; drop offset.`
- After-mode answer has exactly the keys `items, limit, after, nextAfter, hasMore`. Without `after`, nothing changes (same answer, same SQL).
- Window `W = capsOf(ctx.env).list` (1,000 Paid / 100 Free) rows examined per request.
- `nextAfter`: id of the last returned row if `items.length === limit`; else the id of the last row the window examined; else `after` itself. `hasMore`: rows with id > `nextAfter` existed when the request ran.
- Visibility is the same function as today for every caller; no row the caller may not read is returned or described.
- Code, docs, commits in English. Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- femtocms philosophy: very small, remove before add, refuse mistaken input, one rule set on every channel.
- Long test runs: redirect output to `/private/tmp/claude-501/s/072172784103/scratchpad/<name>.txt` and read the tail.

## Review Focus

1. A caller who sees few rows (reader, contributor of one small collection) polling a busy log: every look must advance `nextAfter` by up to W rows even when it returns nothing, and never re-examine rows. (Task 1 window-bound test.)
2. Rows written between two looks, including rows sharing one `at`: each appears exactly once, in id order. (Task 1 "between looks" test.)
3. A restricted collection hidden from a `"*"` contributor, and rows of a collection deleted for good: never in after-mode items. (Task 1 equivalence fixture includes both.)
4. MCP `after` with a negative or fractional number, and `after` + `offset` on MCP: the core's 400 reaches the AI as an error, not a silent page. (Task 3.)
5. CLI `--after` on an empty result must still print the `Next:` line, or a polling script loses its place. (Task 4.)

---

### Task 1: Core after mode and HTTP parameter

**Files:**
- Modify: `worker/src/core/activity.ts` (`ActivityParams`, `activityParams`, `listActivity`, new exported types)
- Modify: `worker/src/core/query.ts:65` (`KNOWN_PARAMS.activity` gains `"after"`)
- Test: `worker/test/activity.test.ts` (new `describe("reading after a row id")`)

**Interfaces:**
- Produces:
  - `ActivityParams` gains `after?: number`.
  - `export interface ActivityOffsetPage { items: ActivityItem[]; limit: number; offset: number; hasMore: boolean; nextOffset?: number }`
  - `export interface ActivityAfterPage { items: ActivityItem[]; limit: number; after: number; nextAfter: number; hasMore: boolean }`
  - `listActivity(ctx, params): Promise<ActivityOffsetPage | ActivityAfterPage>`
  - `export const activityWindow = (env: Env): number => capsOf(env).list;` (use the same env type `capsOf` takes)
  - HTTP `GET /api/activity?after=<digits>` (route code unchanged; parsing in `activityParams`).

- [ ] **Step 1: Write the failing tests** in `worker/test/activity.test.ts`, reusing the file's `log`/`as`/`read` helpers and `fixtures/users` (`userCtx`, `seedUser`, `childKey`, `userKey`). Free env (W = 100) unless stated.
  - `after mode answers oldest first with exactly items, limit, after, nextAfter, hasMore`: 3 rows; `read({ after: 0 })` → `Object.keys(r).sort()` equals `["after","hasMore","items","limit","nextAfter"]`, ids ascending, `nextAfter` = last id, `hasMore` false.
  - `a filled page continues at its last row`: 5 rows, `{ after: 0, limit: 2 }` → 2 items, `nextAfter` = items[1].id, `hasMore` true; following `nextAfter` yields the other 3 exactly once; the page that ends exactly on the newest row has `hasMore` false.
  - `after beyond the newest row, and on an empty log, gives nextAfter = after`: `{ after: 999999 }` → `{ items: [], nextAfter: 999999, hasMore: false }`; empty log `{ after: 0 }` → `nextAfter: 0`.
  - `rows written between looks appear once, ties in id order`: look, then write 3 rows with the same `at` (one earlier `at` than existing rows too), look with the kept `nextAfter` → exactly those 3, ascending id.
  - `one look examines at most the window`: 250 rows a reader may not read, then one own `user.update` row about the reader; reader looks from 0: first answer `items: []`, `nextAfter` = id of the 100th row, `hasMore: true`; second `nextAfter` = 200th id, `hasMore: true`; third returns the own row, `hasMore: false`. On `paidEnv()` (W = 1,000) one look returns it.
  - `after mode reads exactly what the newest-first log shows, for every kind of caller` (the equivalence test): seed ≥ 250 rows across entry/collection/media/user/key/site rows in public and private collections, a restricted collection, a collection deleted for good, public and private files, published entries, own and others' drafts, invitees of a delegate. For each ctx — owner admin, admin on a child key, manager, `{"*": "contributor"}`, `{"*": "editor"}`, `{ news: "editor", inbox: "contributor" }`, editor scoped to `["news"]`, reader, delegate (`canInvite`) — collect every page following `nextAfter` with `limit: 7` while `hasMore`, and `expect(collected).toEqual(newestFirst.reverse())` where `newestFirst` = `listActivity(ctx, { limit: 1000 })` on `paidEnv()` (whole items, so keyId/connection masking matches too). Also with `{ collection: "news" }`, `{ action: "entry." }` and `{ target: <an entry id> }` combined.
  - `after must be a non-negative whole number and never goes with offset`: core `read({ after: -1 })`, `1.5`, `NaN`, `2 ** 53` → rejects `{ code: "bad_request", message: 'Invalid after (received "<value>")' }`; `read({ after: 5, offset: 0 })` → `bad_request` whose hint contains `nextAfter`.
  - `GET /api/activity takes after`: with an admin key via `app.request`: `?after=0` → 200 with `nextAfter`; `?after=abc`, `?after=-1`, `?after=`, `?after=1.5`, `?after=%205` → 400 `bad_request`; `?after=1&offset=0` → 400.

- [ ] **Step 2: Run to see them fail**
  Run: `npx vitest run worker/test/activity.test.ts > /private/tmp/claude-501/s/072172784103/scratchpad/t1.txt 2>&1; tail -40 …/t1.txt`
  Expected: the new tests FAIL (unknown param / no `nextAfter`), the old ones pass.

- [ ] **Step 3: Implement**
  - `activityParams`: `after` read from the query: `/^\d+$/` and `Number.isSafeInteger(Number(v))` → number, else throw the after error. One helper `badAfter(received: string): FemtoError` with message `Invalid after (received "<v>")` and hint `after is the nextAfter of an earlier answer: a row id, a whole number (0 starts at the oldest row kept).` used by both HTTP parsing and the core check.
  - `listActivity` (after auth, before building terms): if `params.after !== undefined`, refuse when not `Number.isSafeInteger(after) || after < 0`, and when `params.offset !== undefined` (`bad_request`, message `after and offset do not go together`, hint `after continues from nextAfter; drop offset.`).
  - In after mode the non-manager branch takes the per-row walk the `target` path takes (`else if (params.target !== undefined || after !== undefined)`) — never the union branches; update that comment. Manager/admin terms are already per row.
  - After-mode page SQL: `SELECT ${columns} FROM (SELECT * FROM activity WHERE id > ${param(after)} ORDER BY id LIMIT ${param(W)}) a${whereSql(where)} ORDER BY a.id LIMIT ${param(limit)}` (exactly `limit`, not `limit + 1`).
  - Edge statement (its own binds `[after, W]`): `SELECT e.last, EXISTS (SELECT 1 FROM activity x WHERE x.id > e.last) AS more FROM (SELECT max(id) AS last FROM (SELECT id FROM activity WHERE id > ?1 ORDER BY id LIMIT ?2)) e`.
  - Run both in one `ctx.db.batch([page, edge])` (one round trip, one consistent snapshot). Then: if `items.length === limit` → `nextAfter = items.at(-1).id`, `hasMore = last !== null && (nextAfter < last || more === 1)`; else `nextAfter = last ?? after`, `hasMore = more === 1`.
  - Row mapping shared with offset mode (extract the existing `rows.map` into one local function).

- [ ] **Step 4: Run to see them pass**
  Same command. Expected: all of `activity.test.ts` PASS; then `npx vitest run worker/test/activity*.test.ts worker/test/http.test.ts` PASS (offset mode untouched).

- [ ] **Step 5: Commit** `feat: activity log reads after a row id, oldest first, in a bounded window`

### Task 2: Cost: plans and rows read, window confirmed

**Files:**
- Test: `worker/test/query-plans.test.ts` (`describe("activity log plans")`)
- Test: `worker/test/rows-read.test.ts` (`describe("rows read by the activity log (50,000 rows)")`)
- Modify (only if measurement demands): `worker/src/core/activity.ts`

**Interfaces:**
- Consumes: Task 1's `listActivity` after mode, `activityWindow`.

- [ ] **Step 1: Plan test** `after mode walks the window by rowid without sorting, for every kind of caller`: for owner, manager, `contributor()`, `scoped("news")`, `userCtx({ news: "editor", inbox: "contributor" })`, reader, each `activityPlan(ctx, { after: 0 })` matches `/SEARCH activity USING INTEGER PRIMARY KEY \(rowid>\?\)/` and not `/TEMP B-TREE(?! FOR json_group_array\(DISTINCT\))/`, `/activity_collection|activity_public_media|activity_at\b/`. Same with `{ after: 0, target: "e_1" }`. (The `activityPlan` proxy captures the statement containing `FROM activity a`; the edge statement does not contain it.)

- [ ] **Step 2: Rows-read tests** on the 50,000-row `seedLog()` (plus the `c_big` entries of the first test so band lookups find entries), each measuring **both** statements of the batch (sum of every stat whose SQL contains `FROM activity`): for admin (`createCtx(... "admin" ...)`), `userCtx("contributor", "u_co", "co")` (`"*"`, band), and `userCtx({ big: "editor", small: "contributor" }, ...)` (no `"*"`, band), on `paidEnv()` (W = 1,000) and Free (W = 100):
  - nothing new (`after` = max id): total ≤ 5;
  - a typical look (`after` = max id − 20): total ≤ 200;
  - a full window from far back (`after` = 1,000): total ≤ 5 × W + 100 for every case, and the dense admin case stops early (≤ limit + W + 10 with `limit: 50`).
  Write the measured numbers in a comment above the describe, in the file's existing style. If any case exceeds its bound, report the numbers (do not add an index; adjusting SQL shape within Task 1's semantics is allowed).

- [ ] **Step 3: Run** `npx vitest run worker/test/query-plans.test.ts worker/test/rows-read.test.ts > …/t2.txt 2>&1; tail -40 …/t2.txt` → PASS.

- [ ] **Step 4: Commit** `test: activity after mode plans and rows read pinned`

### Task 3: MCP `list_activity` after

**Files:**
- Modify: `worker/src/mcp/server.ts` (`registerActivityTool`)
- Modify: `worker/src/mcp/instructions.ts` (`ACTIVITY_NOTE`)
- Update: `worker/test/__snapshots__/mcp-instructions-*.txt`, `mcp-tools-*.json` (regenerate with `-u`, then read the diff)
- Test: `worker/test/mcp.test.ts` (or the file where `list_activity` is already exercised)

**Interfaces:**
- Consumes: `listActivity` after mode (core does all validation).

- [ ] **Step 1: Failing test** `list_activity takes after and answers nextAfter and hasMore`: call the tool with `{ after: 0, limit: 2 }` over 3 rows → structured/text result has `nextAfter` (2nd id) and `hasMore: true`; `{ after: -1 }` and `{ after: 1, offset: 0 }` → tool error carrying the core message.
- [ ] **Step 2: Run** the MCP test file → FAIL.
- [ ] **Step 3: Implement**
  - inputSchema `after: z.number().int().optional().describe("Read what happened after this row id, oldest first: the nextAfter you kept from your last look (0 = from the oldest row kept). Not with offset.")`.
  - Tool description: replace the last sentence with `Page with limit and offset like list_entries, newest first; or pass after to read what happened since your last look, oldest first, and keep the answer's nextAfter for the next look (hasMore: look again now).`
  - `ACTIVITY_NOTE` gains one sentence: `To see what changed since you last looked, call list_activity with after=<the nextAfter you kept> and keep the new nextAfter where you keep your notes (never in a public place).`
- [ ] **Step 4: Run** the MCP test file and `npx vitest run worker/test/mcp-snapshots.test.ts worker/test/mcp-tool-list.test.ts -u`; read `git diff worker/test/__snapshots__` (only the activity text changes), then run them again without `-u` → PASS.
- [ ] **Step 5: Commit** `feat: list_activity takes after (nextAfter, hasMore)`

### Task 4: CLI `femtocms activity --after`

**Files:**
- Modify: `cli/src/commands/activity.ts`
- Test: `cli/test/activity.test.ts`

**Interfaces:**
- Consumes: HTTP `GET /api/activity?after=` answer `ActivityAfterPage` shape.

- [ ] **Step 1: Failing tests**
  - `activityList` sends `after` only when given: `{ after: "12" }` → query `{ after: "12" }`; with `offset` too, both are sent (the server refuses; one rule set).
  - Human output with `--after 12` against a fake answer `{ items: [two rows oldest first], limit: 50, after: 12, nextAfter: 40, hasMore: false }`: table rows in the order given, last line exactly `Next: --after 40`; with `hasMore: true` the last line is `Next: --after 40 (more waiting: run it again now)`; with `items: []` the output is `(none)` then `Next: --after 12`. No `More: --offset` line in after mode.
  - `--json` prints the answer as is.
- [ ] **Step 2: Run** `npx vitest run cli/test/activity.test.ts` → FAIL.
- [ ] **Step 3: Implement** `--after <id>` option (`"Show what happened after this row id, oldest first (the Next: --after value of your last look; 0 = from the oldest row kept)"`); `ActivityOpts.after?: string | number`; sent as `String(o.after)`; `humanActivity` adds the `Next:` line when the answer has a numeric `nextAfter`. Update the command description to `Show what happened on the site and who did it, newest first, or since a row with --after (what your role may read)`.
- [ ] **Step 4: Run** → PASS (CLI tests may time out under load: re-run the file alone before calling it a failure).
- [ ] **Step 5: Commit** `feat: femtocms activity --after prints Next: --after <id>`

### Task 5: Docs, version 0.38.0, CHANGELOG

**Files:**
- Modify: `docs/reference.md` (### Activity log; CLI table row `activity`; HTTP API bullet for `GET /api/activity`; MCP table row `list_activity`)
- Modify: `README.md:113` (activity row)
- Modify: `cli/src/commands/guide.ts` (one sentence where `femtocms activity` is mentioned)
- Modify: `package.json`, `package-lock.json` (top two `version` fields), `cli/test/deploy.test.ts:1361-1363`
- Modify: `CHANGELOG.md` (new `## 0.38.0 (2026-12-22)` on top)

- [ ] **Step 1: Reference.** In ### Activity log, after **Filters**, a bullet **Checking for changes (`after`).** covering: `after=<id>` (non-negative whole number; `0` = from the oldest row kept), oldest first by id; combines with every filter and `limit`; refused with `offset`; answer `{ items, limit, after, nextAfter, hasMore }` and the `nextAfter` rule; one request examines at most as many rows as the site's list maximum (1,000 on Workers Paid, 100 on Free), so a look may return no items yet move `nextAfter` on, and a look with nothing new reads about one row; `nextAfter` may be the id of a row you cannot read (it shows only that something happened after your last readable row, never what or where); an `after` older than the oldest kept row continues from the oldest; one rule on CLI, HTTP and MCP. Then a short **How to look** paragraph: femtocms does not notify; an AI in a chat looks at the start of its work, an always-on program every few minutes; keep `nextAfter` where you keep other notes, never in a public place; `hasMore: true` means look again now. Update the CLI table row (`--after <id>`, `Next: --after <n>`), the HTTP bullet (after mode answer) and the MCP row (`after?`).
- [ ] **Step 2: README and guide.** README activity row: add `--after <id>` to see what changed since your last look. guide.ts: one sentence, e.g. `To see what changed since your last look, run femtocms activity --after <the Next: value you kept>.`
- [ ] **Step 3: Version.** `0.38.0` in package.json, package-lock.json (lines 3 and 9), and the deploy test (`is version 0.38.0`).
- [ ] **Step 4: CHANGELOG** `## 0.38.0 (2026-12-22)`: one intro line (reading the log from where you left off; no database change), `### Added` bullets for after mode (HTTP/CLI/MCP, window, nextAfter/hasMore, offset refusal), and the checking-for-changes guidance. No `### Action needed` (nothing to do), so `cli/assets/upgrade-notes.json` stays as is.
- [ ] **Step 5: Run** `npx vitest run cli/test/deploy.test.ts cli/test/upgrade-notes.test.ts worker/test/hints-cli-names.test.ts` → PASS.
- [ ] **Step 6: Commit** `chore: 0.38.0 (activity after), docs, CHANGELOG`

### Final gate (controller)

`npm run build:worker && npm run typecheck && npm test && npm run build` with output in the scratchpad; all green.
