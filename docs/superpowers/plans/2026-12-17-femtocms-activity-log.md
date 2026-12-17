# femtocms activity log — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One site-wide, append-only activity log (who did what, when, through which connection) written in the same D1 batch as every recorded operation, readable by managers and admins over HTTP (`GET /api/activity`), the CLI (`femtocms activity`) and MCP (`list_activity`).

**Architecture:** Schema 10 (`0008_v10.sql`) adds the `activity` table. A new core module `worker/src/core/activity.ts` builds the log statements (one `INSERT … SELECT` per operation, rows as one JSON array or straight from SQL, plus a bounded retention `DELETE`) and reads the log with the manager reach rule. `Ctx` gains the calling key; every recorded core operation appends the log statements to its existing batch, guarded so a write that changed nothing logs nothing.

**Tech Stack:** TypeScript, Cloudflare Workers (Hono), D1, R2, vitest (+ `@cloudflare/vitest-plugin` for `worker/test`), commander CLI, MCP SDK, zod.

**Spec:** `docs/superpowers/specs/2026-12-17-femtocms-activity-log-design.md` (commit a767f50). Read all of it; the "Knock-on effects" and "Reading it" decisions bind like the rest.

## Global Constraints

- Gate before the final review: `npm run build:worker && npm run typecheck && npm test && npm run build` (CLI tests need `npm run build` first; about 26 "Network connection lost" lines are known noise). Redirect long output to a file under `/private/tmp/claude-501/s/072172784103/scratchpad/` and read its tail.
- Code, comments, docs, messages and CHANGELOG in English. Every commit message ends with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never bump the version. Never use bare `git stash`. Never print keys or tokens.
- Philosophy: very small; remove before adding; never silently ignore a mistaken input (unknown query params → 400 through `assertKnownParams`; MCP tools are `z.strictObject` through `strictInputs`); Free-plan CPU matters: "logging must not add per-row work in JavaScript beyond building one JSON array" (spec).
- Spec, verbatim: "Written in the same D1 batch as the operation it records: an operation never succeeds without its row." "A save that changes nothing (already a no-op for revisions) logs nothing." "Never stored: entry data, key plaintext or hashes, request bodies."
- Anti-goals (spec): no way to edit or delete log rows through the API, CLI or MCP, not even for an admin (only retention removes rows); no notifications, webhooks or alerting; no per-key or per-collection permissions; never a second copy of entry content.
- Not recorded (spec Non-goals): reads, sign-ins, failed or refused requests, preview URLs, media uploads and alt-text edits, deploy/upgrade/destroy, scheduled times passing, and the owner key `bootstrapSql` writes. `export` leaves the log out.
- Schema 9 → 10 through one new file `worker/migrations/0008_v10.sql` and `SCHEMA_VERSION = 10` (keep the comment listing the files). Migrations are read from the directory by `wrangler d1 migrations apply` (deploy/upgrade, `cli/src/deploy/cloudflare.ts`), by `migrate` in `cli/src/local-runner.ts` (dev) and by `readD1Migrations` in `worker/vitest.config.ts`; there is no bundled list to edit. No triggers (`cli/test/split-sql.test.ts` forbids them).
- `worker/src/public/embed.client.js` and `dist/` are generated: never commit them. No new dependencies.

## Review Focus

1. **A write that did not happen logs nothing.** A guarded update that lost a race (`changedWhileSaving`), a manager's refused conditional write (users, keys), a failed batch item, a refused media move: no activity row (Task 2 test `a save that lost a race logs nothing`, Task 3 test `a refused media move logs nothing`, Task 4 test `a promotion before a manager's revoke logs nothing`).
2. **No-op saves log nothing.** PATCH with the same data, unpublishing a draft, publishing with nothing changed, a batch item that comes back `unchanged`, `webhook clear` with no URL, `updateUser` to the same name and role, `collections update` with the same definition (Task 2 test `no-op saves log nothing`, Task 3 test `an unchanged collection update logs nothing`, Task 4 test `no-op people and webhook calls log nothing`).
3. **A manager's view.** Admin-key rows (`key.create`/`key.revoke`/`key.connect` of an admin's or reader's key) are absent; rows by an admin show `keyId: null, connection: null`; the same for an admin over MCP; an admin over HTTP sees everything (Task 5 test `a manager sees every row but not admins' keys or connections`).
4. **Emptying the trash with a trashed collection.** One `trash.empty` row per entry deleted for good (those trashed with the collection too), per collection and per media, each with its title or name; `target=<entry id>` still finds `entry.trash` and `trash.empty` after the entry is gone (Task 3 test `emptying the trash logs every item it deletes, entries of a trashed collection too`).
5. **No secrets in the log.** No key plaintext or hash, no entry data, and the webhook row holds only the URL's origin (deploy hook URLs carry their secret in the path) (Task 4 test `webhook rows hold only the origin`; Task 4 test `key rows never hold the key or its hash`).

## Decisions the spec left to the builder (ledger)

Each line: the ruling, then what it costs if wrong.

- **Table.** `id INTEGER PRIMARY KEY` (a rowid, not an `ids.ts` id): no per-row JS for 1,000-row batches and a stable tie order (`ORDER BY at DESC, id DESC`). Columns `at, user_id, user_name, key_id, connection, action, target_type, target_id, collection, label, detail` (TEXT; only `at`, `action`, `target_type` NOT NULL); no foreign keys (rows outlive users, keys and entries). Indexes `activity_at (at)` and `activity_target (target_type, target_id)`. Cost if wrong: an id format change later (nothing exports the log).
- **Connection name.** `COALESCE(k.label, k.prefix)`: a connection (OAuth child) key's label *is* the client name (`issueChildKey` stores it), so this is the spec's "client name, else label, else prefix". A child whose client name was unusable shows its prefix.
- **Guarding.** A log INSERT that follows a single-row write sits directly after it with `changes() = 1` in its WHERE; one that follows a multi-row write is guarded by state (`deleted_at = <this operation's time>`); a batch that is all-or-nothing (entries batch with its assertions, import, empty trash, trash/restore of a collection, reset) needs no guard. The log statements never sit between a write and a statement that reads `changes()` (the batch assertions).
- **Retention** runs on write: every call of `logRows`/`logSelect` adds `DELETE FROM activity WHERE id IN (SELECT id FROM activity WHERE at < ? LIMIT 500)` (cutoff = `ctx.now()` minus 365 days) to the same batch. An index probe that reads about one row when nothing expired. Not in the cron (it is opt-in). Cost if wrong: one cheap statement per logged write.
- **Entry actions.** One rule for every save (`entryAction`): no row before → `entry.create`; draft → published → `entry.publish`; published → draft → `entry.unpublish`; otherwise `entry.update`. It applies to PUT on a single collection too (the spec's "PUT is entry.update" is read as "PUT is not an action of its own"; a PUT that publishes answers "who published this"). `restoreRevision` logs `entry.restore_revision` (detail `{"revision":"r_…"}`), `requestReview` `entry.request_review` (only when the flag was not set). A create made published carries detail `{"status":"published"}`.
- **Entry label** is `entryTitle(fields, data, slug, id)` (JS, data already in hand) where the save has the data, and `ENTRY_TITLE_SQL` (same rule in SQL) where it does not (trash, restore, empty trash). A test pins that both agree.
- **Details** (small JSON, camelCase keys): `user.add` `{"role"}` (+ `"restored":true`); `user.update` `{"name":{"from","to"}}` and/or `{"role":{"from","to"}}` (only what changed); `user.remove` `{"keys":n}` (active keys revoked with them); `key.create` `{"user":name}` (+ `"revoked":n` with replace); `key.revoke` `{"user":name,"children":n}`; `key.connect` `{"user":name,"client":clientName,"replaced":n}`; `collection.update` `{"changed":[property names]}` (+ `"renamed":[{from,to}]`); `collection.trash`/`collection.restore` `{"entries":n}`; `media.replace` `{"version":n}`; `media.restore_version` `{"version":n,"from":m}`; `media.trash` from prune `{"prune":true}`; `site.import` `{"collections","entries","media","users","keys"}`; `site.reset` `{"collections","media"}`. Everything else NULL.
- **Webhook rows** (`target_type` `site`, `target_id` NULL): `label` is `new URL(url).origin` only. `webhook.clear` logs only when a URL was set; `site.reset` only when something moved.
- **Key rows** carry the key's own label or prefix as `label` and the owner's name in `detail.user`; `user_id` is always the caller. `key.connect` is logged at the token exchange (when the key is made); its caller is the approving parent key's user and key.
- **Reading.** `since` inclusive, `until` exclusive; both any ISO 8601 date-time `Date.parse` accepts, normalized to UTC; otherwise `400 bad_request`. `user` is a name (any case) or id resolved through `findUser` (removed users too); unknown → `404 not_found` (`userNotFound`). `action` is a known action or a known area prefix ending in `.` (`entry.`, `collection.`, `media.`, `trash.`, `user.`, `key.`, `webhook.`, `site.`); anything else `400 bad_request` listing them. `collection` and `target` are exact matches. `limit` default 50, 1 to the plan's list cap (larger is lowered, like lists); `offset` ≥ 0. Response `{ items, limit, offset, hasMore, nextOffset? }`, newest first.
- **Item shape:** `{ id, at, action, targetType, targetId, collection, label, user, userId, keyId, connection, detail }` (`user` is the name snapshot; `detail` parsed; absent values `null`).
- **Reach for readers:** `inReachSql(ctx, "u")` decides: empty (an admin over HTTP/CLI) → everything; otherwise (a manager, or an admin with `viaMcp`) key rows are kept only when the target key's user is in reach, and `keyId`/`connection` are NULL unless the caller user is in reach. Keys are never deleted (import only inserts), so the join always finds the key.
- **`activity` becomes a reserved collection name** (`GET /api/activity` is registered before `/:c`); the CHANGELOG says so, as for `render`.
- **CLI durations:** `--since`/`--until` take `<n>m|h|d|w` (minutes, hours, days, weeks before now) or anything else, sent as typed (the server checks it).
- **MCP:** `list_activity` is registered with the people tools (managers and admins), on the `viaMcp` context.

---

### Task 1: Schema 10, the activity module's writers, and the calling key on `Ctx`

**Files:**
- Create: `worker/migrations/0008_v10.sql`, `worker/src/core/activity.ts`, `worker/test/activity.test.ts`
- Modify: `worker/src/core/schema.ts`, `worker/src/core/context.ts`, `worker/src/core/keys.ts` (`keyStatement`, `callerFromKeyRow`), `worker/src/http/auth.ts`, `worker/test/setup.ts` (add `"activity"` to the emptied tables)
- Test: `worker/test/activity.test.ts`, `worker/test/migrations.test.ts`, `worker/test/http.test.ts`; version numbers in `cli/test/schema-check.test.ts`, `cli/test/local-runner.test.ts`, `cli/test/deploy.test.ts`

**Interfaces:**
- Produces (`context.ts`): `export interface CallerKey { id: string; connection: string }`; `Ctx.key?: CallerKey | null` (optional, so contexts built without one log NULL); `createCtx(env, origin, role, user?, key?: CallerKey)`.
- Produces (`keys.ts`): `keyStatement` also selects `COALESCE(k.label, k.prefix) AS connection`; `callerFromKeyRow` returns `{ role, user, keyId, connection, lastUsedAt }`. `callerCtx` passes `{ id: keyId, connection }` to `createCtx`.
- Produces (`activity.ts`):
  - `export const ACTIONS` (readonly tuple of the 27 actions in the spec table: `entry.create`, `entry.update`, `entry.publish`, `entry.unpublish`, `entry.trash`, `entry.restore`, `entry.restore_revision`, `entry.request_review`, `collection.create`, `collection.update`, `collection.trash`, `collection.restore`, `media.replace`, `media.restore_version`, `media.trash`, `media.restore`, `trash.empty`, `user.add`, `user.update`, `user.remove`, `key.create`, `key.revoke`, `key.connect`, `webhook.set`, `webhook.clear`, `site.import`, `site.reset`), `export type Action`; `export type TargetType = "entry" | "collection" | "media" | "user" | "key" | "site"`.
  - `export interface ActivityRow { action: Action; targetType: TargetType; targetId: string | null; collection?: string | null; label?: string | null; detail?: Record<string, unknown> | null }`
  - `export const INSERT_ACTIVITY = "INSERT INTO activity (at, user_id, user_name, key_id, connection, action, target_type, target_id, collection, label, detail)"`
  - `export function logRows(ctx: Ctx, rows: ActivityRow[], opts?: { when?: string }): D1PreparedStatement[]` — `[]` for no rows; else `[INSERT_ACTIVITY SELECT <at, caller binds>, json_extract(j.value,'$.action'), … FROM json_each(?) j WHERE <when or 1>, retention]`. `detail` goes in as JSON text (`json_extract` of an object gives text) or NULL.
  - `export function logSelect(ctx: Ctx, select: string, binds: unknown[]): D1PreparedStatement[]` — `select` is a SELECT whose columns are `action, target_type, target_id, collection, label, detail` in that order; the caller's `at, user_id, user_name, key_id, connection` are prepended as bound values; then retention.
  - `export function retention(ctx: Ctx): D1PreparedStatement` (the ledger's DELETE; `ACTIVITY_KEEP_DAYS = 365`, `ACTIVITY_PRUNE_BATCH = 500`).
  - `export const ENTRY_TITLE_SQL: string` — for aliases `e` (entries) and `c` (collections): the first `text` field's value when it is a non-empty string, else `e.slug`, else `e.id` (field names are `FIELD_NAME_RE`, so `'$.' || name` is a safe path).
  - `export function entryAction(before: { status: Status } | null, after: { status: Status }): Action`.

- [ ] **Step 1: Write the failing tests**
  - `migrations.test.ts`: the list test ends with `"0008_v10.sql"`, version `"10"`, and `activity` exists with indexes `activity_at` and `activity_target`; `schema 9 → 10 keeps everything and adds an empty activity table` (apply all but `0008_v10.sql`, seed a user and a key, apply all: rows unchanged, `SELECT COUNT(*) FROM activity` = 0, version `"10"`); `0008_v10.sql runs again over a schema 10 database`; `schemaState`: `SCHEMA_VERSION` 10, `"10"` current, `"3"`…`"9"` upgradable, `"11"` newer. Other tests that expect `"9"` after applying everything expect `"10"`.
  - `activity.test.ts`:
    - `logRows writes the caller, the key and the rows` — ctx `{ ...userCtx("editor","u_ed","ed"), key: { id: "k_1", connection: "claude.ai" }, now: () => new Date("2026-12-17T00:00:00.000Z") }`; batch `logRows(ctx, [{ action:"entry.update", targetType:"entry", targetId:"e_1", collection:"news", label:"Hello", detail:{ a: 1 } }, { action:"site.reset", targetType:"site", targetId:null }])`; rows equal `{ at:"2026-12-17T00:00:00.000Z", user_id:"u_ed", user_name:"ed", key_id:"k_1", connection:"claude.ai", action:"entry.update", target_type:"entry", target_id:"e_1", collection:"news", label:"Hello", detail:'{"a":1}' }` and the second with NULL collection/label/detail; a context without `key` writes NULL key_id and connection.
    - `when changes() = 1 follows the write before it` — seed a settings row; batch `[UPDATE settings … WHERE key = 'x' (1 row), ...logRows(ctx, three rows, { when: "changes() = 1" })]` inserts 3 rows; with an UPDATE that matches nothing, 0 rows.
    - `logSelect takes its rows from SQL` — `logSelect(ctx, "SELECT 'user.add', 'user', id, NULL, name, NULL FROM users WHERE id = ?", ["u_ed"])` writes one row with label `ed`.
    - `retention removes rows older than 365 days, 500 at a time` — insert 600 rows at `2025-12-16T23:59:59.999Z` and one at `2025-12-17T00:00:00.000Z`; with `now` 2026-12-17T00:00:00.000Z, one `logRows` batch leaves 100 old rows + the boundary row + the new row; a second leaves the boundary row and two new rows.
    - `ENTRY_TITLE_SQL agrees with entryTitle` — collections with fields `[{name:"title",type:"text"}]`, `[{name:"n",type:"number"},{name:"name",type:"text"}]`, `[]`; entries with data `{title:"Hi"}`, `{title:""}`, `{}` (slug `s`), `{}` (no slug), `{n:1,name:"x"}`, `{title:5}`: `SELECT ${ENTRY_TITLE_SQL} AS t FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.id = ?` equals `entryTitle(fields, data, slug, id)` for each.
    - `entryAction` — `(null, draft)` create, `(draft, published)` publish, `(published, draft)` unpublish, `(draft, draft)` and `(published, published)` update.
  - `http.test.ts`: `the calling key is on the context` — with a key created with label `claude-code`, `callerCtx` (through any route that reads `ctx`, or a direct `callerCtx` call on a Hono test context, whichever the file already does) gives `ctx.key = { id: <its id>, connection: "claude-code" }`; a key without label gives its prefix; an `issueChildKey` child with label `Claude` gives `"Claude"`.
  - CLI tests: every pinned current schema `"9"` → `"10"` (`schema-check.test.ts`: `"9"` upgradable, `"10"` current, `"11"` newer; `local-runner.test.ts`: the migration list gains `0008_v10.sql`, "0002 to 0008 are applied … version 10"; `deploy.test.ts` `CURRENT_DB` and "(its schema is not version 10)").
- [ ] **Step 2: Run** `npx vitest run worker/test/activity.test.ts worker/test/migrations.test.ts worker/test/http.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `0008_v10.sql` with a header comment (schema 10, femtocms 0.22.0: the activity log; `IF NOT EXISTS` so a re-run is safe), the table and indexes from the ledger, `UPDATE settings SET value = '10' WHERE key = 'schema_version';`. `schema.ts`: `SCHEMA_VERSION = 10`, comment gains `0008_v10.sql sets 10`. The rest per Interfaces.
- [ ] **Step 4: Run** the same command, then `npm run build && npx vitest run cli/test/schema-check.test.ts cli/test/local-runner.test.ts cli/test/deploy.test.ts`, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: schema 10 activity table, log writers and the calling key on the context`

### Task 2: Entry writes are logged (single writes and batches)

**Files:**
- Modify: `worker/src/core/entries.ts` (`saveRow`, `requestReview`, `restoreRevision`), `worker/src/core/batch.ts` (`saveEntries`)
- Test: `worker/test/entries.test.ts` or a new `worker/test/activity-entries.test.ts` (prefer the new file), plus any statement-count or rows-read test that pins a write batch's shape (`worker/test/rows-read.test.ts`, tests using `fixtures/count-db.ts`): update its expectations, never its intent.

**Interfaces:**
- Consumes: `logRows`, `entryAction`, `retention` (Task 1); `entryTitle` (`revisions.ts`); `sameContent` (`revisions.ts`).
- Produces: `saveRow(ctx, c, w, opts?: { action?: Action; detail?: Record<string, unknown> })` (internal) — logs when `w.row === null` or `!sameContent(w.row, w.change)`: action `opts.action ?? entryAction(w.row, w.change)`, `targetType "entry"`, `targetId w.id`, `collection c.name`, `label entryTitle(c.fields, w.change.data, w.change.slug, w.id)`, detail `opts.detail ?? (create published ? {status:"published"} : null)`; the log statements go directly after the write statement (`statements[write]`) with `when: "changes() = 1"`, before the former-slug statements and the lookups.

- [ ] **Step 1: Write the failing tests** (a helper `activity()` = `SELECT * FROM activity ORDER BY id`; contexts with `key: { id: "k_ed", connection: "claude.ai" }`)
  - `create, update, publish, unpublish log one row each` — create a draft `{title:"A"}` → `entry.create` (label `A`, collection `news`, user `ed`, connection `claude.ai`, detail null); create published → `entry.create` detail `{"status":"published"}`; `updateEntry` data `{title:"B"}` → `entry.update` label `B`; `publishEntry` → `entry.publish`; `unpublishEntry` → `entry.unpublish`.
  - `PUT on a single collection` — first PUT → `entry.create`; PUT with new data → `entry.update`; PUT with `status:"published"` → `entry.publish`.
  - `request review and restore revision` — `requestReview` → `entry.request_review`; again → no new row; `restoreRevision` → `entry.restore_revision` with detail `{"revision":"<id>"}`.
  - `no-op saves log nothing` (Review Focus 2) — `updateEntry` with the stored data; `unpublishEntry` of a draft; `publishEntry` of a published entry with nothing changed; a batch item that comes back `unchanged`: the row count stays.
  - `a save that lost a race logs nothing` (Review Focus 1) — with `holdWrite(ctx, /^\s*UPDATE entries\b/i)` (`fixtures/held-db.ts`), start `updateEntry`, at `reached` change the entry through `env.DB`, release: rejects `conflict`, no `entry.update` row.
  - `a batch logs one row per changed item with its own action` — items: create `a` (draft), update `b`'s data, publish `c` (`status:"published"`), unpublish `d`, leave `e` unchanged: rows in item order `entry.create a`, `entry.update b`, `entry.publish c`, `entry.unpublish d`; nothing for `e`; labels are the titles.
  - `a refused batch logs nothing` — a batch with one invalid item: 422 and no rows.
  - `a batch of the Paid maximum is one log statement` — with the paid plan fixture (`fixtures/plan.ts`), 1,000 creates: 1,000 rows and the write batch holds exactly one `INSERT INTO activity` (count with `countingDb` or by inspecting prepared SQL).
- [ ] **Step 2: Run** `npx vitest run worker/test/activity-entries.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `saveRow` per Interfaces (`createEntry`, `updateEntry`, `publishEntry`, `unpublishEntry`, `putSingle` need no change of their own). `restoreRevision` passes `{ action: "entry.restore_revision", detail: { revision: revisionId } }`. `requestReview` adds `logRows(… "entry.request_review" …, { when: "changes() = 1" })` right after its UPDATE (label from `entryTitle(c.fields, storedData(row), row.slug, row.id)`). `saveEntries`: build one `ActivityRow[]` while building the answer (created/updated items only) and append `...logRows(ctx, rows)` after the revision prune statement (the batch is all-or-nothing).
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: log entry creates, edits, publishes, review requests and revision restores, one row per batch item`

### Task 3: Trash, collections and media are logged

**Files:**
- Modify: `worker/src/core/trash.ts` (`trashEntry`, `moveMedia`, `trashCollection`, `restoreFromTrash`, `emptyTrash`), `worker/src/core/collections.ts` (`createCollection`, `updateCollection`), `worker/src/core/media-versions.ts` (`writeVersion`), `worker/src/core/media-usage.ts` (`pruneMedia`)
- Test: new `worker/test/activity-content.test.ts`

**Interfaces:**
- Consumes: `logRows`, `logSelect`, `ENTRY_TITLE_SQL` (Task 1); `sameJson` (`revisions.ts`).
- Produces: no new exports. Rows per the ledger (entry rows: `collection` = collection name; collection rows: `collection` and `label` = name; media rows: `label` = filename, `collection` NULL).

- [ ] **Step 1: Write the failing tests**
  - `trash and restore an entry` — `trashEntry` → `entry.trash` (label = title); `restoreFromTrash(e)` → `entry.restore`.
  - `create, update, trash and restore a collection` — `createCollection` → `collection.create`; `updateCollection` adding a field → `collection.update` detail `{"changed":["fields"]}`; with a rename → detail includes `"renamed":[{"from":"title","to":"headline"}]`; `trashCollection` with 2 live entries and 1 already trashed → one `collection.trash` row, detail `{"entries":2}`; `restoreFromTrash(c)` → `collection.restore` `{"entries":2}`.
  - `an unchanged collection update logs nothing` (Review Focus 2) — `updateCollection` with the current label and fields.
  - `media replace, restore version, trash, prune and restore` — replace → `media.replace` `{"version":2}` label = new filename; restore version 1 → `media.restore_version` `{"version":3,"from":1}`; `trashMediaMany` two ids → two `media.trash` rows; `pruneMedia({apply:true})` with one unused old item → `media.trash` `{"prune":true}`; `pruneMedia({})` (list only) → nothing; `restoreFromTrash(m)` → `media.restore`.
  - `a refused media move logs nothing` (Review Focus 1) — `trashMediaMany` where one id is used by an entry: `conflict`, no rows; a replace refused by the image rule: no row.
  - `emptying the trash logs every item it deletes, entries of a trashed collection too` (Review Focus 4) — trash entry `x` of `news`; trash collection `pages` (entries `p1` titled "About", `p2` without a title, slug `contact`); trash media `m`; `emptyTrash` → `trash.empty` rows for `x` (entry), `p1` (label "About"), `p2` (label `contact`), `pages` (collection), `m` (media, label = filename): 5 rows, each with its `target_type` and the manager as user; `SELECT action FROM activity WHERE target_id = <x id>` gives `entry.trash`, `trash.empty`.
  - `emptying an empty trash logs nothing`.
- [ ] **Step 2: Run** `npx vitest run worker/test/activity-content.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** (guards per the ledger):
  - `trashEntry`: `logSelect` `SELECT 'entry.trash','entry',e.id,c.name,${ENTRY_TITLE_SQL},NULL FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.id = ? AND changes() = 1` right after the UPDATE. `restoreFromTrash` entry: the same with `entry.restore`. Media restore becomes a batch whose UPDATE gains `AND deleted_at IS NOT NULL`, then `logRows(… media.restore …, { when: "changes() = 1" })`. Collection restore and `trashCollection`: `logSelect` first in the batch, counting the entries that move (`trashed_with = ?` / live entries of the collection) in `json_object('entries', …)`, from the collection row (`deleted_at IS NOT NULL` / `IS NULL`).
  - `moveMedia`: after the guarded UPDATE, `logSelect` from `media WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at = ?` (this move's time). `pruneMedia` apply: the UPDATE and the same `logSelect` (detail `json_object('prune', json('true'))`) in one batch.
  - `writeVersion`: right after the version INSERT, `logSelect` from the newest version row of the item (`ORDER BY version DESC LIMIT 1`) `WHERE … AND changes() = 1`; fix the destructuring of the results.
  - `emptyTrash`: before the DELETEs, three `logSelect`s in the batch: entries matching `gone` (with `ENTRY_TITLE_SQL`, joined to their collection), `collections WHERE deleted_at IS NOT NULL`, media in the same JSON id list.
  - `createCollection`: the INSERT and `logRows` in one batch. `updateCollection`: compare label, description, kind, public, href and the stored fields (`sameJson`) with `current`; when something differs, append `logRows` with the changed property names (and renames) to `[save, ...moves]`.
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: log trash, restore and empty trash per item, collection changes and media replace, restore and trash`

### Task 4: People, keys, OAuth connections, the webhook, import and reset are logged

**Files:**
- Modify: `worker/src/core/users.ts` (`addUser`, `updateUser`, `removeUser`), `worker/src/core/keys.ts` (`createKey`, `revokeKey`, `issueChildKey`), `worker/src/core/webhook.ts` (`setWebhook`, `clearWebhook`), `worker/src/core/transfer.ts` (`writeImport`, `resetSite`)
- Test: new `worker/test/activity-people.test.ts`; `worker/test/oauth.test.ts` (the `key.connect` row)

**Interfaces:**
- Consumes: `logRows`, `logSelect`, `INSERT_ACTIVITY`, `retention` (Task 1).
- Produces: no new exports. `user` rows: `target_type "user"`, `target_id` the user id, `label` the (new) name. `key` rows: `target_id` the key id, `label` its label or prefix, `detail.user` the owner's name.

- [ ] **Step 1: Write the failing tests**
  - `users add, restore, update and remove` — `addUser` → `user.add` `{"role":"editor"}`; `updateUser` rename → `user.update` `{"name":{"from":"ed","to":"ed2"}}` label `ed2`; role change → `{"role":{"from":"editor","to":"manager"}}`; `removeUser` with 2 active keys → `user.remove` `{"keys":2}`; `addUser` again → `user.add` `{"role":"contributor","restored":true}`; `inviteUser` of a new name → `user.add` then `key.create`.
  - `keys create, replace and revoke` — `createKey(…, "ed", { label: "laptop" })` → `key.create` label `laptop`, detail `{"user":"ed"}`; with `replace: true` and 2 other active keys → `{"user":"ed","revoked":2}`; `revokeKey` of a parent with one active OAuth child → `key.revoke` `{"user":"ed","children":1}`; revoking it again (idempotent) → no row.
  - `key rows never hold the key or its hash` (Review Focus 5) — after `createKey`, no column of any activity row contains the plaintext key or `hashKey(key)`.
  - `no-op people and webhook calls log nothing` (Review Focus 2) — `updateUser` with the same name and role; `removeUser` of a removed user; `clearWebhook` with no URL set.
  - `a promotion before a manager's revoke logs nothing` (Review Focus 1) — as the existing keys test (`holdWrite` on `/^\s*UPDATE keys\b/i`, promote at `reached`): `forbidden`, no `key.revoke` row; the same for `updateUser` (`/^\s*UPDATE users\b/i`) → no `user.update` row.
  - `webhook rows hold only the origin` (Review Focus 5) — `setWebhook(admin, "https://api.netlify.com/build_hooks/SECRET123")` → `webhook.set`, label `https://api.netlify.com`, no column contains `SECRET123`; `clearWebhook` → `webhook.clear`.
  - `import and reset` — `importData` of a small export → one `site.import` row with the counts; `resetSite` with 2 collections and 1 media → `site.reset` `{"collections":2,"media":1}`; `resetSite` again → no row.
  - `oauth.test.ts`: `the token exchange logs key.connect for the approving user` — after the full flow with the owner's key (label `cli`), one `key.connect` row: user `owner`, `key_id` = the owner's key id, `connection` `cli`, `target_id` = the new child key id, label = the client name, detail `{"user":"owner","client":"<client name>","replaced":0}`; a second approval for the same client → `"replaced":1`.
- [ ] **Step 2: Run** `npx vitest run worker/test/activity-people.test.ts worker/test/oauth.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Single-row writes become batches with the log statements right after the write (`when: "changes() = 1"` or `… AND changes() = 1` in a `logSelect`); counts in `detail` are taken in SQL before the statement that changes them (`json_object('keys', (SELECT COUNT(*) FROM keys WHERE user_id = ? AND revoked_at IS NULL))` placed after the users UPDATE and before the keys UPDATE; the same for `revoked` and `children`). `updateUser` logs only what differs and nothing when nothing does. `issueChildKey`: after the INSERT, `${INSERT_ACTIVITY} SELECT ?, u.id, u.name, k.id, COALESCE(k.label, k.prefix), 'key.connect', 'key', ?, NULL, ?, json_object(…) FROM keys k JOIN users u ON u.id = k.user_id WHERE k.id = ? AND changes() = 1`, then `retention(ctx)`, before the replace UPDATE (count the keys it will revoke). `setWebhook`/`clearWebhook` per the ledger (`clearWebhook`: a `logSelect` first, `WHERE EXISTS (SELECT 1 FROM settings WHERE key = 'webhook_url')`). `writeImport`: `logRows` in the import batch. `resetSite`: a `logSelect` before the trash statements with `WHERE` collections + media > 0; fix the result destructuring.
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: log people, keys, OAuth connections, the webhook, import and reset`

### Task 5: Reading the log: core, `GET /api/activity` and MCP `list_activity`

**Files:**
- Modify: `worker/src/core/activity.ts` (reader), `worker/src/core/query.ts` (`ReadKind` gains `"activity"`), `worker/src/core/ids.ts` (`RESERVED_COLLECTION_NAMES` gains `"activity"`), `worker/src/http/routes.ts`, `worker/src/mcp/server.ts`, `worker/test/__snapshots__/mcp-instructions-{admin,admin-paid,manager}.txt`
- Test: `worker/test/activity.test.ts`, `worker/test/http.test.ts`, `worker/test/mcp.test.ts`, `worker/test/collections.test.ts` (reserved name)

**Interfaces:**
- Consumes: `inReachSql`, `findUser`, `userNotFound` (`users.ts`); `requireManager`; `limitsOf`; `runPage` (`query.ts`); `assertKnownParams`.
- Produces (`activity.ts`):
  - `export interface ActivityParams { since?: string; until?: string; user?: string; action?: string; collection?: string; target?: string; limit?: number; offset?: number }`
  - `export interface ActivityItem { id: number; at: string; action: string; targetType: string; targetId: string | null; collection: string | null; label: string | null; user: string | null; userId: string | null; keyId: string | null; connection: string | null; detail: Record<string, unknown> | null }`
  - `export async function listActivity(ctx: Ctx, params: ActivityParams): Promise<{ items: ActivityItem[]; limit: number; offset: number; hasMore: boolean; nextOffset?: number }>`
  - `export function activityParams(query: URLSearchParams): ActivityParams` (ints like `parseListParams`' `limit`/`offset`, the same `bad_request` for a non-integer).
  - `KNOWN_PARAMS.activity = ["since", "until", "user", "action", "collection", "target", "limit", "offset"]`.

- [ ] **Step 1: Write the failing tests**
  - `activity.test.ts` (seed rows with `logRows` at fixed times through contexts of different users and keys):
    - `newest first, paged` — 3 rows; `limit: 2` → the two newest, `hasMore: true`, `nextOffset: 2`; `offset: 2` → the oldest, `hasMore: false`, no `nextOffset`; same `at` → higher id first; the item shape as in Interfaces with `detail` parsed.
    - `filters` — `since` inclusive and `until` exclusive (normalized: `"2026-12-17T09:00:00+09:00"` equals `"2026-12-17T00:00:00Z"`); `user` by name in another case and by id (a removed user too); `action: "entry.publish"` exact and `"entry."` prefix; `collection`; `target`.
    - `mistaken filters are refused` — `since: "yesterday"` → `bad_request`; `action: "entry.delete"` and `action: "entry"` → `bad_request` naming the known actions and prefixes; `user: "nobody"` → `not_found`.
    - `limit follows the plan` — default 50; `limit: 5000` → 100 on Free, 1000 on Paid; `limit: 0` → 1.
    - `only managers and admins read it` — editor, contributor, reader → `forbidden` (`This operation requires the manager or admin role`); public → `unauthorized`.
    - `a manager sees every row but not admins' keys or connections` (Review Focus 3) — rows: by the owner (admin, key `k_own`/`cli`) `entry.publish`; by a manager (key `k_mia`/`claude.ai`) `entry.update`; `key.create` targeting the owner's real key, a reader's real key and an editor's real key. A manager: 4 rows (no owner-key or reader-key `key.create`), the owner's row has `keyId: null, connection: null`, the manager's row keeps them; an admin over HTTP: all 5 rows, nothing blank; an admin with `viaMcp: true`: as the manager.
  - `http.test.ts`: `GET /api/activity` — 200 with `items` for an admin key; `?order=x` → 400 `Unknown query parameter "order"` listing the names; `?limit=abc` → 400; editor key → 403; no key → 401. A collection named `activity` cannot be created (`collections.test.ts`: `"activity" is a reserved name`).
  - `mcp.test.ts`: `list_activity is there for managers and admins only` (tools list of contributor and editor lacks it; manager and admin have it); `list_activity refuses an unknown argument` (`{ foo: 1 }` → the strict error); `list_activity over MCP hides admins' keys from an admin too`. The instruction snapshots of manager, admin and admin-paid change by the two lines below; contributor and editor are byte-identical.
- [ ] **Step 2: Run** `npx vitest run worker/test/activity.test.ts worker/test/http.test.ts worker/test/mcp.test.ts worker/test/collections.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `listActivity`: `requireManager`; validate per the ledger; one page statement `SELECT a.* (keyId/connection through CASE when reach applies) FROM activity a WHERE <filters> AND <key-row reach> ORDER BY a.at DESC, a.id DESC LIMIT ? OFFSET ?` (limit + 1) through `runPage`. Reach SQL per the ledger, only when `inReachSql(ctx, "u") !== ""`.
  - Route `api.get("/activity", …)` in a `// --- activity log (manager or admin) ---` section before the entries section: `assertKnownParams(q, "activity")`, then `listActivity(ctx, activityParams(q))`.
  - MCP, in `registerPeopleTools` (on its `viaMcp` ctx), `annotations: READ`:
    - description: `"What happened on this site and who did it, newest first: creates, edits, publishes, trash and deletes, collection and media changes, people and keys. Each item names the user, the connection (keyId, connection), the action and the target (with its title or name at the time). It never holds content: list_revisions has earlier versions of an entry. Filter by since/until (ISO 8601), user (name or id), action (e.g. \"entry.publish\", or \"entry.\" for every entry action), collection or target (an id). Page with limit and offset like list_entries."`
    - inputs: `since`, `until`, `user`, `action`, `collection`, `target` (`z.string().optional()` with one-line descriptions), `limit`, `offset` (`z.number().int().optional()`; limit's description names the plan cap as `list_entries` does).
  - Instructions: the non-admin `You can` list gains (when `rights.people`) `"- see what happened and who did it (list_activity)"`; after `PEOPLE_NOTE` (both branches) a constant `ACTIVITY_NOTE = "For \"what happened?\" or \"who published, changed or deleted this?\", call list_activity before guessing; it names the person and the connection, not the content."` Regenerate the three snapshots with the test's update flag and read the diff: exactly these lines.
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: read the activity log over HTTP (GET /api/activity) and MCP (list_activity); activity is a reserved name`

### Task 6: `femtocms activity`, the reference and the CHANGELOG

**Files:**
- Create: `cli/src/commands/activity.ts`, `cli/test/activity.test.ts`
- Modify: `cli/src/index.ts` (`registerActivity`), `docs/reference.md`, `CHANGELOG.md`
- Test: `cli/test/activity.test.ts` (model it on `cli/test/users.test.ts`)

**Interfaces:**
- Consumes: `GET /api/activity` (Task 5); `clientFor`, `guarded`, `isJson` (`commands/admin.ts`); `print`, `table` (`output.ts`).
- Produces: `export function cliTime(value: string, now: Date): string` (`<n>m|h|d|w` → ISO of now minus that; anything else unchanged); `export async function activityList(client: FemtoClient, o: { since?; until?; user?; action?; collection?; target?; limit?; offset? }, now?: Date)` (sends only the given options as query parameters); `export function registerActivity(program: Command): void`.

- [ ] **Step 1: Write the failing tests**
  - `cliTime` — `("1d", 2026-12-17T00:00:00Z)` → `"2026-12-16T00:00:00.000Z"`; `"30m"`, `"12h"`, `"2w"`; `"2026-12-01"` unchanged; `"1y"` unchanged (the server refuses it).
  - `activity sends the filters` — a fake client records `GET /api/activity?since=…&user=hana&action=entry.&limit=20`; options not given are not sent.
  - `human output` — columns `at`, `user`, `via`, `action`, `target` (`<collection>/<label>` for entries, else label, else target id, else `-`), `via` = connection or `-`; `(none)` for no items; `More: --offset <n>` when `hasMore`; `--json` prints the response as is.
- [ ] **Step 2: Run** `npm run build && npx vitest run cli/test/activity.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the command: `femtocms activity` — description `Show what happened on the site and who did it, newest first (manager or admin)`; options `--since <time>` (`ISO time, or a duration before now: 30m, 12h, 7d, 2w`), `--until <time>`, `--user <name>`, `--action <action>` (`e.g. entry.publish, or entry. for every entry action`), `--collection <name>`, `--target <id>`, `--limit <n>`, `--offset <n>`.
  - `docs/reference.md`: a section `### Activity log` after `### Revisions` (what is recorded, the row, who reads it and the manager rule, the filters, 365-day retention, not exported, the `deploy`/`dev` owner key not logged); the role table gains `| Read the activity log | | | | yes (admins' keys and connections hidden) | yes |`; `activity` joins the reserved names (line ~91); the HTTP API, CLI and MCP tool lists name `GET /api/activity`, `femtocms activity` and `list_activity`; "Export and import" says the log is not exported; "Schema version" names 10.
  - `CHANGELOG.md`: a `## Unreleased` heading above `## 0.21.0 (2026-12-17)` with `### Action needed` (`activity` is a reserved collection name: an existing collection named `activity` still reads and updates by entry, but `GET /api/activity` is now the activity log, so move its content to a collection with another name; `upgrade` applies schema 10, and teammates who want `femtocms activity` update the CLI) and `### Added` (the activity log: what it records, who reads it, the three ways in, retention, not exported).
- [ ] **Step 4: Run** `npm run build && npx vitest run cli/test/activity.test.ts`, then the full gate — Expected: PASS.
- [ ] **Step 5: Commit** `feat: femtocms activity; reference and CHANGELOG for the activity log`
