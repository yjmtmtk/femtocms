# femtocms 0.37.0 Fences Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fences inside one company: restricted collections closed to `"*"`, contributors reading only their own drafts, private files that open only for those who can read an entry holding them, refused `status` for callers who read no drafts, own log rows for everyone with a key, child keys with a narrower table, reader invitations, and small fixes. Database version 20, version 0.37.0.

**Architecture:** Pure table helpers (`expandTable`, `meetTables`, `effectiveTable`, `checkedKeyRoles`) live in `worker/src/core/roles.ts`. Authentication computes one **effective table** per request (the user's stored table expanded with implicit `visitor` entries for restricted collections, then met with a child key's own table) and puts it in `ctx.user.roles`, so every existing check (`roleIn`, `collectionsAtLeast`, `collectionsSql`, `mediaOpenSql`, MCP rights) follows without new branches; the stored table stays beside it for guards and answers. Contributor visibility enters through the two visibility functions (`visibleWhere`, `canRead`) and one helper (`seesDraftsOf`); file visibility through `mediaOpenSql`; log visibility through `listActivity`.

**Tech Stack:** TypeScript, Cloudflare Workers + D1 (SQLite JSON1), Hono, `@modelcontextprotocol/sdk` + zod 4, vitest (pool-workers project for `worker/test`, node project for `cli/test`), commander.

**Spec:** `docs/superpowers/specs/2026-12-21-femtocms-0-37-0-fences-design.md` (read the sections a task names; quoted texts in it are exact copy unless this plan rules otherwise).

## Global Constraints

- Work only in `/Users/tomotakayajima/Desktop/yjm/git/femtocms/.worktrees/fence0370` (branch `fence0370`). Never merge, push, tag, publish, deploy, or touch a Cloudflare account or `~/.config/femtocms`. Never use bare `git stash`. Never print keys, tokens or tickets.
- Every commit message ends with a blank line then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- "femtocms stays very small": remove before add, one rule set for the CLI, the HTTP API and MCP, never silently ignore mistaken input, refinement over compatibility before 1.0. No aliases or shims; delete branches that become unreachable.
- "Database version 20, migration `0018_v20.sql`. Two added columns and one partial index. No table rebuild, nothing deleted, no data moved." The SQL is the spec's Storage block, verbatim.
- "Authentication stays one statement." The query-count tests (`worker/test/round-trips.test.ts`, `worker/test/rows-read.test.ts`, `worker/test/mcp-tool-list.test.ts`) keep their statement counts.
- The stored table (guards `AND roles = ?` / `d.roles = ?`, `users list`, `GET /api/me` `roles`, export) and the effective table (every access check) are never swapped: `CallerUser.storedRoles` vs `CallerUser.roles`.
- Contexts without a user (cron, preview tokens, the renderer, `createCtx(env, origin, "admin" | "public")`) are unchanged: their own role in every collection.
- Decided by the owner: `restricted` defaults to `false`; managers and delegates do not manage reader-only users; the log shows own `user.*` rows; balances count every line; key tables only on child keys.
- Words: "data" not "db", "HTTP API" not REST, "database version".
- Docs (reference, README, guide), CHANGELOG, upgrade notes and version only in Tasks 13 and 14; MCP instruction texts in Task 13 (tool schemas change where their task changes them).
- Run `npm run build:worker` before any `cli/test` file that uses the local runner. Single test file: `npx vitest run <path>`. Snapshots: `npx vitest run worker/test/mcp-snapshots.test.ts -u`, then read the diff and keep only intended changes. Before each commit run `npm run typecheck` and the test files the task touched plus every `worker/test` file whose name matches the task's area. The full gate (Task 14 only, output redirected to a file, read the tail): `npm run build:worker && npm run typecheck && npm test && npm run build`. Known noise: "Network connection lost" lines and workerd warnings from raw non-ASCII header tests.

## Review Focus

- **A delegate on a narrowed child key.** `canInvite` reads false for a key with its own table, but the same person's root key still invites, and its writes are guarded by the stored table text. Expected: the child key gets the people refusal; the root key's invite works and is never refused as "changed meanwhile". Test: Task 3 `a delegate's child key with a table cannot invite; the root key still invites under the stored-table guard`.
- **A restricted collection trashed and restored, or created later.** Only live restricted collections expand. Expected: restoring it closes it again at the next request; one created later with `restricted: true` is closed at once to an existing `"*"` reader. Test: Task 3 `a restricted collection created after the key, and one restored from the trash, are closed at the next request`.
- **A contributor's counts and pages.** `total=1`, `offset` and `stats` must count only published entries plus own drafts, or the numbers reveal others' drafts. Test: Task 4 `a contributor's total and stats count only published entries and its own drafts`.
- **An id that moves inside the same entry.** A private id moved from a file field into a Markdown link (or between list items) of the same entry was already in the stored data, so it is kept. Test: Task 8 `an id moved from a field into a Markdown link of the same entry is kept`.
- **A holder that stops being readable.** Unpublishing (or expiring) the only published holder of a private file closes it for a reader at once; a signed link already made keeps working. Test: Task 7 `unpublishing the only holder closes the file for a reader; a link made before still opens`.

---

## File map

| File | Responsibility in 0.37.0 | Tasks |
|---|---|---|
| `worker/src/core/roles.ts` | Pure: expand, meet, effective table, child-key table check | 1 |
| `worker/migrations/0018_v20.sql`, `core/schema.ts`, `core/key-format.ts` (`bootstrapSql`) | Database version 20 | 2 |
| `worker/src/core/collection-def.ts`, `collections.ts`, `types.ts`, `transfer.ts` | `restricted` on definitions, answers, update warning, export/import | 2 |
| `worker/src/core/key-auth.ts`, `context.ts`, `role-table.ts`, `users.ts`, `access.ts` | Effective table at authentication, restricted hint, never-wider on expanded tables | 3 |
| `worker/src/core/query.ts`, `entries.ts`, `stats.ts`, `present.ts`, `revisions.ts`, `preview.ts`, `batch.ts`, `trash.ts`, `media-usage.ts`, `sitemap.ts` | Contributor reads only its own drafts | 4 |
| `worker/src/core/unique.ts`, `entries.ts`, `batch.ts`, `media-delete.ts`, `trash.ts` | Holders and refusals name only readable entries | 5 |
| `worker/src/core/access.ts`, `entries.ts`, `stats.ts` | `status` refused without the right to read drafts | 6 |
| `worker/src/core/media-access.ts`, `present.ts` | Private file open rule | 7 |
| `worker/src/core/media-access.ts`, `write-plan.ts`, `entries.ts`, `batch.ts` | A write may add only openable private files | 8 |
| `worker/src/core/activity.ts` | Contributor rows by target, own rows, readers read the log | 9 |
| `worker/src/core/keys.ts`, `http/routes.ts`, `mcp/server.ts`, `cli/src/commands/keys.ts` | Child keys with a table | 10 |
| `worker/src/core/keys.ts`, `handover.ts`, `invitations.ts`, `oauth/routes.ts`, `key-auth.ts`, `access.ts`, `media*.ts`, `entries.ts` | Reader invitations, server small fixes | 11 |
| `cli/src/client.ts` (or wherever the CLI maps errors), `cli/src/commands/media.ts`, `keys.ts` | CLI small fixes | 12 |
| `worker/src/mcp/instructions.ts`, `docs/reference.md`, `README.md`, `cli/src/commands/guide.ts` | Instructions and docs | 13 |
| `CHANGELOG.md`, `cli/assets/upgrade-notes.json`, `package.json`, `package-lock.json`, `cli/test/deploy.test.ts` | Release | 14 |

## Shared interfaces (later tasks use these names exactly)

```ts
// worker/src/core/roles.ts (Task 1, pure)
export function expandTable(table: RoleTable, restricted: readonly string[]): { table: RoleTable; implicit: string[] };
export function meetTables(a: RoleTable, b: RoleTable): RoleTable;
export function effectiveTable(user: RoleTable, key: RoleTable | null, restricted: readonly string[]): { roles: RoleTable; implicit: string[] };
export function checkedKeyRoles(input: unknown): RoleTable;
// topRole({}) === "reader" (an empty effective table: no collection reachable, no /mcp, no staff gate)

// worker/src/core/context.ts (Task 3)
export interface CallerUser {
  id: string; name: string; role: UserRole;   // topRole(roles)
  roles: RoleTable;                            // effective table: every access check reads this
  storedRoles: RoleTable;                      // the user's stored table: guards (rolesJson), GET /api/me roles, people answers
  keyRoles: RoleTable | null;                  // the calling key's own table (a child key with --roles), else null
  implicit: readonly string[];                 // restricted collections the user's "*" no longer reaches (for the refusal hint)
  restricted: readonly string[];               // every live restricted collection, read by the authentication statement
  canInvite: boolean;                          // the user's, but false whenever keyRoles is not null
}
export function createCtx(env: Env, origin: string, role: Role,
  user?: { id: string; name: string; roles?: RoleTable; storedRoles?: RoleTable; keyRoles?: RoleTable | null;
           implicit?: readonly string[]; restricted?: readonly string[]; canInvite?: boolean },
  key?: CallerKey): Ctx;   // defaults: storedRoles = roles, keyRoles null, implicit [], restricted []

// worker/src/core/role-table.ts (Task 3, Task 4)
export async function restrictedNames(ctx: Ctx): Promise<string[]>;      // fresh read, names sorted: for tables that are not the caller's
export function seesDraftsOf(ctx: Ctx, collection: string): "all" | "own" | "none"; // editor+ (or internal staff) all; contributor own; else none
export function viewerIn(ctx: Ctx, collection: string): Viewer;           // { role: readRoleIn(ctx, c), userId: ctx.user?.id ?? null }

// worker/src/core/query.ts (Task 4)
export interface Viewer { role: Role; userId: string | null }
export function visibleWhere(collection: Collection, viewer: Viewer, requested: ListStatus, now: string, pin?: boolean): { where: string[]; binds: unknown[]; status: ListStatus };
export function listWhere(collection: Collection, params: Pick<ListParams, "filter" | "status">, viewer: Viewer, now: string, order?: OrderKey[]): { whereSql: string; binds: unknown[]; status: ListStatus };
export function buildListQuery(collection: Collection, params: ListParams, viewer: Viewer, now: string, maxLimit: number): ListQuery;

// worker/src/core/entries.ts (Task 4)
export function canRead(ctx: Ctx, c: Collection, row: { status: Status; publishedAt: string | null; unpublishAt: string | null; createdBy: string | null }): boolean;

// worker/src/core/media-access.ts (Tasks 7, 8)
export function mediaOpenSql(ctx: Ctx, opts?: { alias?: string; held?: { collection: string; ids: string[] }; min?: "reader" | "editor" }): OpenSql;
export async function hiddenMedia(ctx: Ctx, ids: string[], opts?: { collection?: string; adding?: boolean }): Promise<Set<string>>;
export async function assertAddableMedia(ctx: Ctx, c: Collection, items: { before: Record<string, unknown> | null; after: Record<string, unknown>; path: string }[]): Promise<void>;
export const MEDIA_NOT_FOUND = "media not found (missing, in the trash, private to another collection, or a file you may not open)";

// worker/src/core/access.ts (Task 6)
export function assertCanAskStatus(ctx: Ctx, c: Collection, status: ListStatus | undefined): void;
```

---

### Task 1: Pure table helpers

**Files:**
- Modify: `worker/src/core/roles.ts`
- Test: `worker/test/roles.test.ts`

**Interfaces:**
- Produces: `expandTable`, `meetTables`, `effectiveTable`, `checkedKeyRoles`, and `topRole({}) === "reader"` (see Shared interfaces).

Rules (spec "Where it shows", "Storage and enforcement", "Valid tables and the bound"):
- `expandTable`: only when `table["*"]` is `reader`, `contributor` or `editor`, add `visitor` for every name in `restricted` the table does not name; `implicit` = the added names, sorted. Any other table (manager, admin, submitter, no `"*"`) comes back unchanged with `implicit: []`. The result is canonical (`"*"` first, names sorted).
- `meetTables`: for `"*"` and every key of both tables, the lower of `roleOf(a, k)` and `roleOf(b, k)` by `roleRank` (public, visitor and submitter are all "none"). Write the stored shape: `"*"` when its meet is not none; a named entry only where it differs from the `"*"` meet; `visitor` for a name whose meet is none while `"*"` is present; no `visitor` entries without a `"*"`. Canonical order. Two tables with nothing in common give `{}`.
- `effectiveTable(user, key, restricted)`: `const u = expandTable(user, restricted)`; key null → `{ roles: u.table, implicit: u.implicit }`; else `roles = meetTables(u.table, expandTable(key, restricted).table)` and `implicit = u.implicit.filter((n) => roleOf(roles, n) === "public")`.
- `checkedKeyRoles(input)`: `checkedRoles(input)` first (so shape errors keep their messages), then every value must be `reader`, `contributor`, `editor` or `visitor`; otherwise `validation_failed` `Invalid roles` with one issue per offending key: `{ path: "roles.<key>", message: "a child key's table takes reader, contributor, editor and visitor", received: <value> }`.
- `topRole`: an empty table returns `"reader"`; update its comment ("a valid stored table always holds reader or above; an empty effective table reads as a reader that reaches no collection").

- [ ] **Step 1: Write the failing tests** in `worker/test/roles.test.ts`, a `describe("0.37.0 table helpers")` with:
  - `expandTable adds visitor entries only for a "*" of reader, contributor or editor`: `expandTable({ "*": "reader", news: "editor" }, ["hr", "news"])` → `{ table: { "*": "reader", hr: "visitor", news: "editor" }, implicit: ["hr"] }`; same for contributor and editor; `{ "*": "manager" }`, `{ "*": "admin" }`, `{ form: "submitter" }`, `{ news: "editor" }` come back equal with `implicit: []`; `{ "*": "reader", hr: "reader" }` with `["hr"]` → unchanged, `implicit: []`.
  - `meetTables takes the lower role per key and writes the stored shape`: `meetTables({ "*": "manager" }, { "*": "editor" })` → `{ "*": "editor" }`; `meetTables({ "*": "editor", payroll: "reader" }, { "*": "reader", news: "editor" })` → `{ "*": "reader" }`; `meetTables({ "*": "reader", hr: "visitor" }, { "*": "editor", hr: "editor" })` → `{ "*": "reader", hr: "visitor" }`; `meetTables({ news: "editor" }, { "*": "reader" })` → `{ news: "reader" }`; `meetTables({ news: "editor" }, { blog: "editor" })` → `{}`; every pair of `reader`/`contributor`/`editor`/`manager`/`admin` as `"*"` meets to the lower rank.
  - `effectiveTable expands both tables before the meet and keeps implicit names still closed`: user `{ "*": "editor" }`, key `{ "*": "reader", hr: "reader" }`, restricted `["hr"]` → `{ roles: { "*": "reader", hr: "visitor" }, implicit: ["hr"] }`; key null → `{ roles: { "*": "editor", hr: "visitor" }, implicit: ["hr"] }`; user `{ "*": "reader", hr: "editor" }`, key `{ "*": "reader" }`, `["hr"]` → `{ roles: { "*": "reader", hr: "visitor" }, implicit: [] }`.
  - `checkedKeyRoles accepts reader, contributor, editor and visitor only`: `{ "*": "reader", payroll: "visitor" }` and `{ invoices: "reader" }` pass canonically; `{ "*": "manager" }` throws `validation_failed` with issue path `roles.*` and the message above; `{ form: "submitter" }` → issue path `roles.form`; `{ "*": "visitor" }` keeps `checkedRoles`' issue (`"*" cannot be visitor: leave "*" out instead`).
  - `topRole of an empty table is reader`: `expect(topRole({})).toBe("reader")`.
- [ ] **Step 2: Run** `npx vitest run worker/test/roles.test.ts` — expect FAIL (functions not exported).
- [ ] **Step 3: Implement** the four functions and the `topRole` change in `worker/src/core/roles.ts` (pure, no new imports beyond `./errors` and `./ids`).
- [ ] **Step 4: Run** `npx vitest run worker/test/roles.test.ts` and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat(roles): expand, meet and effective tables; child-key table check`.

---

### Task 2: Database version 20 and `restricted` collections in storage, definitions, answers and transfer

**Files:**
- Create: `worker/migrations/0018_v20.sql`
- Modify: `worker/src/core/schema.ts` (`SCHEMA_VERSION = 20`), `worker/src/core/key-format.ts` (`bootstrapSql`, if it embeds the schema version or columns), `worker/src/core/collection-def.ts` (zod `baseShape` gains `restricted: z.boolean().optional()`), `worker/src/core/collections.ts` (`CollectionRow`, `toCollection`, create/update store and log `restricted`, the update warning), `worker/src/core/types.ts` (`Collection.restricted: boolean`), `worker/src/core/entries.ts` (`WITH_COLLECTIONS_SQL` and its `toCollection` call carry `c.restricted`), `worker/src/core/transfer.ts`, `cli/src/commands/collections.ts` (a `restricted` column: `yes` or `-`)
- Test: `worker/test/migrations.test.ts`, `worker/test/collections.test.ts`, `worker/test/transfer.test.ts`, `cli/test/commands.test.ts` (or the file that tests `collections list` output), MCP snapshots

**Interfaces:**
- Produces: `collections.restricted` (0/1), `keys.roles` (TEXT, NULL), index `collections_restricted`; `Collection.restricted: boolean` on every collection object; `restrictedNames` is Task 3's.

Rules: spec sections 1 "Setting it", "Storage and migration", "Export and import".
- A non-boolean `restricted` on create or update is `422 validation_failed` on `restricted` (use the same error path the definition checks already produce for a bad boolean like `public`).
- `collection.update` rows get `restricted` in `detail.changed` like any definition change (check that the existing change detection picks the new property up; add it if it lists properties).
- **Update warning** (only when `restricted` changes; one query over `users`): active users (`removed_at IS NULL`) whose stored `roles` has a `"*"` of `reader`, `contributor` or `editor` and no entry for the collection, names sorted. Text, with `n` users and at most 20 names then ` and <n-20> more`:
  - to true: `restricted: ${n} user${n === 1 ? "" : "s"} read${n === 1 ? "s" : ""} "${c}" only through "*" and no longer reach${n === 1 ? "es" : ""} it: ${names}. Give them an entry (users update <name> --roles ...,${c}=<role>) if they should.`
  - to false: `restricted off: ${n} user${n === 1 ? "" : "s"} now reach${n === 1 ? "es" : ""} "${c}" through "*": ${names}.`
  - No warning when `n` is 0. The warning goes in the update answer's `warnings` (add the field to `UpdatedCollection` if it has none, the way `createCollection` answers warnings).
- Export: every collection carries `restricted` (`true`/`false`). Import: absent is `false`; a non-boolean is `validation_failed` on `collections[i].restricted`. The file `version` stays 1.

- [ ] **Step 1: Write the failing tests:**
  - `migrations.test.ts`: `a v19 database becomes v20 with restricted 0, keys.roles NULL and the partial index` — build a v19 database the way the file's existing upgrade tests do (collections, a child key, a pending invitation), apply migrations, assert `schema_version = '20'`, `SELECT restricted FROM collections` all 0, `SELECT roles FROM keys` all NULL, `collections_restricted` in `sqlite_master`, and each pre-existing key still authenticates (`callerFromKeyRow(await keyStatement(...).first(), now)` gives the same `role`). Update any test that pins version 19 to 20.
  - `collections.test.ts`: `restricted is stored, answered and logged`: create with `restricted: true` → answer `restricted: true`; create without → `false`; `restricted: "yes"` → `validation_failed` with an issue on `restricted`; update toggles it and the `collection.update` row's `detail.changed` includes `restricted`.
  - `collections.test.ts`: `switching restricted warns with the users that lose or gain "*"`: seed `sato {"*":"reader"}`, `ito {"*":"editor"}`, `mgr {"*":"manager"}`, `hr {"*":"reader","hr-files":"editor"}`, a removed `gone {"*":"reader"}`, a submitter; update `hr-files` to `restricted: true` → `warnings` equals `['restricted: 2 users read "hr-files" only through "*" and no longer reach it: ito, sato. Give them an entry (users update <name> --roles ...,hr-files=<role>) if they should.']`; back to false → `['restricted off: 2 users now reach "hr-files" through "*": ito, sato.']`; with 23 such users the names end `… and 3 more.` / `… and 3 more`; with only `hr` and `mgr` there is no warning; an update that does not change `restricted` never warns.
  - `transfer.test.ts`: `export and import carry restricted`: round trip keeps `true`; an import file without `restricted` imports as `false`; `restricted: 1` is `validation_failed` on `collections[0].restricted`.
  - CLI: `collections list prints a restricted column` with `yes` and `-`.
- [ ] **Step 2: Run** those files — expect FAIL.
- [ ] **Step 3: Implement**: the migration (spec SQL verbatim), `SCHEMA_VERSION = 20`, `bootstrapSql` brought in line (whatever it embeds for a fresh database must equal migrations 1..18 applied), the property through definitions, rows, objects, writes, the warning, export/import and the CLI column. Update the MCP snapshots (`-u`) and confirm the only change is the new `restricted` property in collection input schemas.
- [ ] **Step 4: Run** the test files above, `worker/test/mcp-snapshots.test.ts`, `worker/test/definition-guard.test.ts` and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: database version 20; restricted collections stored, answered, warned and transferred`.

---

### Task 3: Effective tables at authentication; restricted collections take effect

**Files:**
- Modify: `worker/src/core/key-auth.ts` (`keyStatement` adds `k.roles AS key_roles` and `(SELECT json_group_array(name) FROM collections WHERE restricted = 1 AND deleted_at IS NULL) AS restricted`; `ActiveKeyRow`; `Caller.user` gains the `CallerUser` fields; `callerFromKeyRow` calls `effectiveTable`; `findActiveKey`'s `user.role` is `topRole` of the effective table), `worker/src/core/context.ts` (`CallerUser`, `createCtx` per Shared interfaces), `worker/src/http/auth.ts` and any other place a `Caller` becomes a `Ctx` (pass every new field), `worker/src/core/role-table.ts` (`restrictedNames`; `assertRoleIn` restricted hint), `worker/src/core/users.ts` (`delegateBinds` and every guard use `rolesJson(ctx.user!.storedRoles)`; `assertGrantable` and `assertReinvitable` compare `expandTable(table, ctx.user!.restricted).table` against `ctx.user!.roles`; `updateUser`'s `widerInvitees` compares `expandTable(invitee, r).table` against `expandTable(next.roles, r).table` with `r = await restrictedNames(ctx)`, read only when there are invitees to compare; `getMe` returns `roles: storedRoles`, `role: ctx.user.role`, and `keyRoles` when not null), `worker/test/fixtures/users.ts` (`userCtx` options `restricted?: string[]` and `keyRoles?: RoleTable`, building the context with `effectiveTable`)
- Test: `worker/test/restricted.test.ts` (new), `worker/test/role-table.test.ts`, `worker/test/delegation.test.ts`, `worker/test/round-trips.test.ts`, `worker/test/http.test.ts` (`GET /api/me`)

**Interfaces:**
- Consumes: Task 1 helpers; Task 2 columns.
- Produces: `CallerUser` (Shared interfaces), `restrictedNames(ctx)`, the fixture options. Every later task builds restricted or child-key contexts with `userCtx(table, id, name, undefined, { restricted, keyRoles })` or through real keys over HTTP.

Rules: spec 1 "Behavior", "Where it shows", "Refusals", "Never wider"; 6 "Storage and enforcement" (`ctx.user.roles` is the effective table, `ctx.role = topRole(effective)`, a child key with its own table never invites, delegate guards compare stored text); `GET /api/me` per 6 "Answers and log".
- Ruling (plan): the restricted subquery is always read (no `CASE` skip): it reads one partial-index row per restricted collection, and `ctx.user.restricted` is then always true for key callers.
- Restricted hint in `assertRoleIn` when `ctx.user.implicit.includes(collection)`: `"${c}" is restricted: "*" does not reach it. Ask a manager or admin to name it in your roles (users update ${ctx.user.name} --roles ...,${c}=<role>).` (Ruling: `<you>` is filled with the caller's user name.) The message stays `This key has no role in "${c}"`.
- MCP: `/mcp` rights, the tool list and its cache key read `ctx.user.roles` / `ctx.role` already; confirm nothing there reads a stored table, and that the tools/list cache key changes when the effective table changes.

- [ ] **Step 1: Write the failing tests** (`worker/test/restricted.test.ts` unless named otherwise; use real keys over `app.request` for the auth cases and `userCtx` with `restricted` for core cases):
  - `a "*" reader does not list, read, expand into, stat, or write a restricted collection; a named entry, a manager and an admin do`: collections `hr-files` (`public: false`, `restricted: true`) and `news`; `{"*":"reader"}` key: `GET /api/collections` lacks `hr-files`, `GET /api/hr-files` is `404 Collection "hr-files" not found`, an entry of `news` referencing an `hr-files` entry expands to `null`, `?stats=` is 404; `{"*":"reader","hr-files":"reader"}`, `{"*":"manager"}` and `{"*":"admin"}` keys list and read it.
  - `a "*" editor's write in a restricted collection is refused with the restricted hint`: `403`, message `This key has no role in "hr-files"`, hint exactly `"hr-files" is restricted: "*" does not reach it. Ask a manager or admin to name it in your roles (users update ed --roles ...,hr-files=<role>).`
  - `a restricted public collection reads as public to everyone and is written only by named users`.
  - `a restricted collection created after the key, and one restored from the trash, are closed at the next request` (Review Focus).
  - `switching restricted off opens it to "*" at the next request`.
  - `prune leaves the files of a restricted collection to its named editors` (a `{"*":"editor"}` caller's prune does not move them).
  - `the authenticated read is still one statement` — `round-trips.test.ts`: existing counts unchanged with one restricted collection present.
  - `a delegate cannot give a restricted collection it does not name, and an invitee's "*" passes against it` (`delegation.test.ts`): delegate `{"*":"editor"}` with `hr-files` restricted; inviting `{"*":"reader","hr-files":"reader"}` → `403 A user you invite gets no more than you have`, hint `Wider than yours in: hr-files (reader; you are visitor). Give a lower role there, or ask a manager or admin.`; inviting `{"*":"reader","news":"editor"}` passes.
  - `widerInvitees after narrowing compares expanded tables` (`delegation.test.ts`): an admin narrows the delegate to `{"*":"reader","news":"editor"}` with `hr-files` restricted; an invitee `{"*":"reader"}` is not named; an invitee `{"*":"reader","hr-files":"reader"}` is named.
  - `a child key's own table narrows it at every request` (insert `keys.roles` directly with SQL on a child key: `{"*":"reader"}` under an editor): it reads, a write is `403`, `/mcp` is `403 A read key cannot use MCP...`; narrowing the user (`users update`) to `{"news":"editor"}` makes the child reach only `news` at its next request; widening the user to `{"*":"manager"}` leaves it reader.
  - `an empty effective table reads as a visitor everywhere` (user `{news:"editor"}`, key table `{blog:"editor"}`): every collection read is a visitor's, every write `403`, `GET /api/me` answers `role: "reader"`.
  - `a delegate's child key with a table cannot invite; the root key still invites under the stored-table guard` (Review Focus).
  - `GET /api/me shows the stored table, keyRoles and the effective strongest role` (`http.test.ts`): a manager's child key with table `{"*":"editor"}` → `roles: {"*":"manager"}`, `keyRoles: {"*":"editor"}`, `role: "editor"`; a root key has no `keyRoles` property.
- [ ] **Step 2: Run** the files — expect FAIL.
- [ ] **Step 3: Implement** per Files and Rules. Update existing tests that build `CallerUser` literals or read `ctx.user.roles` for stored-table purposes.
- [ ] **Step 4: Run** the new and touched files plus `role-table.test.ts`, `access.test.ts`, `invitations.test.ts`, `users.test.ts`, `own-keys.test.ts`, `mcp-tool-list.test.ts`, `rows-read.test.ts` and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: effective role tables at authentication; restricted collections closed to "*"`.

---

### Task 4: A contributor reads only its own drafts

**Files:**
- Modify: `worker/src/core/query.ts` (`Viewer`; `visibleWhere`, `listWhere`, `buildListQuery` take a `Viewer`), `worker/src/core/role-table.ts` (`viewerIn`, `seesDraftsOf`), `worker/src/core/entries.ts` (`canRead` signature; `getEntryRecord`; `listEntryRecords`; every write by id and `requestReview` turns another's draft into `entryNotFound` before the edit rule), `worker/src/core/stats.ts`, `worker/src/core/sitemap.ts` (`{ role: "public", userId: null }`), `worker/src/core/present.ts` (references, embeds, built-in `href` expand through the new `canRead`), `worker/src/core/revisions.ts` (list, get, restore only for an entry the caller can read, live or trashed), `worker/src/core/preview.ts`, `worker/src/core/batch.ts` (update items: that item's `not_found`), `worker/src/core/trash.ts` (trash list and restore), `worker/src/core/media-usage.ts` (`getUsage` counts what the caller can read), `worker/src/core/access.ts` (remove the contributor branch of `assertCanEdit` that becomes unreachable only where it truly is)
- Test: `worker/test/contributor-drafts.test.ts` (new), plus existing tests whose expectations change (`entries.test.ts`, `revisions.test.ts`, `trash.test.ts`, `batch.test.ts`, `preview.test.ts`, `query.test.ts`, `query-plans.test.ts`, `stats.test.ts`)

**Interfaces:**
- Consumes: Task 3 contexts.
- Produces: `Viewer`, `viewerIn`, `seesDraftsOf`, the new `canRead` (Shared interfaces). Tasks 5 and 9 use `seesDraftsOf`.

Rules: spec 2 (the whole "Every read path" table, except the unique/slug and refusal rows, which are Task 5).
- `visibleWhere`: role `contributor` adds `(status = 'published' OR created_by = ?)` (bind `viewer.userId`); with `userId` null it adds `status = 'published'`. `status=draft` for a contributor is therefore `status = 'draft' AND created_by = ?`, `pending` adds the review flag, `all` is published + own drafts. Editors and above unchanged; readers and visitors unchanged.
- `canRead`: staff role in the collection → contributor: `status === "published" || (createdBy !== null && createdBy === ctx.user?.id)`; editor and above: true. Others unchanged.
- Writes by id, `requestReview`, preview, revisions, trash restore of another's draft: `404` `Entry "<id>" not found in collection "<c>"` after `assertStaffIn` (a reader still gets `403` first). Batch update: that item's `not_found`.
- Balance stays as it is (counts every line). Do not touch `balance.ts` reads.
- Trash list: entries a contributor could read live (published, or its own drafts); a published entry an editor trashed stays visible.

- [ ] **Step 1: Write the failing tests** in `worker/test/contributor-drafts.test.ts`: collection `inbox` (`public: false`); contributors `c1`, `c2` (`{inbox:"contributor"}`), editor `ed`; `c1` and `c2` each create a draft, `ed` creates a published entry and a draft, and one draft has `created_by` NULL (insert or update directly).
  - `a contributor lists published entries and its own drafts` for `status` `draft`, `pending` (after `requestReview`), `all` and the default; `ed` sees all.
  - `a contributor's total and stats count only published entries and its own drafts` (Review Focus): `total: true` and `readStats` with `status: "all"`.
  - `another's draft is not found on get, request-review, preview, revisions, update, trash and restore`: each `not_found` with message `Entry "<id>" not found in collection "inbox"`; batch update of that id → item `not_found`; `c1`'s own draft works on each.
  - `a reference or embed to another's draft reads as unseen`: an `inbox` entry of `c1` with a reference field to `c2`'s draft presents `null` (and is left out of a `multiple`).
  - `a contributor's trash list holds published entries and its own drafts`.
  - `a draft with no creator is invisible to contributors`.
  - `a balance counts every line for a contributor` (ledger collection; `c2`'s draft line is counted in `c1`'s `readBalance`).
  - `usage counts what the contributor can read`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** per Files and Rules; keep `query-plans.test.ts` plans on the same indexes (the contributor's draft list uses `entries_status`).
- [ ] **Step 4: Run** the new file and every file listed under Test plus `present.test.ts`, `sitemap.test.ts`, `feed.test.ts`, `site-render.test.ts`, `role-table.test.ts`, and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: a contributor reads only the drafts it created`.

---

### Task 5: Holders and refusals name only entries the caller can read

**Files:**
- Modify: `worker/src/core/unique.ts` (`uniqueLookupSql` also selects `e.status`, `e.created_by`; `uniqueIssues(c, data, results, readable: (holder: { status: Status; createdBy: string | null }) => boolean)` replaces `nameHolders`), `worker/src/core/entries.ts` (`conflictFrom`), `worker/src/core/batch.ts` (slug conflict and unique issues per item), `worker/src/core/media-delete.ts` (`namedUses`, line ~401), `worker/src/core/trash.ts` (collection trash refusal, line ~252)
- Test: `worker/test/contributor-drafts.test.ts` (extend), `worker/test/indexes.test.ts` / `submitter.test.ts` where unique answers are pinned

**Interfaces:**
- Consumes: `seesDraftsOf(ctx, collection)` from Task 4.
- Produces: `uniqueIssues` with a `readable` predicate (a submitter passes `() => false`).

Rules: spec 2 rows "Unique values and slugs taken by an entry it cannot read" and "Refusals that name entries".
- A holder is readable when `seesDraftsOf` is `"all"`, or `"own"` and (`status === "published"` or `createdBy === ctx.user.id`), trashed holders included.
- Unique: readable holders are named as today; unreadable ones are not named (no id, slug or trash state). When no holder is named the error is `validation_failed` `Invalid input` with hint `Use another value.` (the submitter's answer).
- Slug: an unreadable holder gives `409` `slug "<s>" is already in use in collection "<c>"` with hint `Use a different slug.` (no trash hint).
- Refusals naming entries name only readable ones and count the rest without naming (the 0.36.0 rule for readers, extended to a contributor's unreadable drafts).

- [ ] **Step 1: Write the failing tests** (extend `contributor-drafts.test.ts`): `a unique value held by another's draft is refused without naming it; one held by a published entry is named`; `a slug held by another's trashed draft gets the plain hint`; `a media delete refusal names only entries the contributor can read and counts the rest`; same for a submitter (unchanged answer).
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the touched files plus `batch.test.ts`, `media-permissions.test.ts`, `trash.test.ts`, `entries.test.ts`, and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: conflicts and refusals name only entries the caller can read`.

---

### Task 6: Asking for drafts without the right is refused

**Files:**
- Modify: `worker/src/core/access.ts` (`assertCanAskStatus`), `worker/src/core/entries.ts` (`listEntryRecords` calls it after the collection is found), `worker/src/core/stats.ts` (`readStats` likewise), `worker/src/core/query.ts` (`listWhere` keeps forcing `published` for non-staff only as a guard)
- Test: `worker/test/status-refusal.test.ts` (new), `cli/test/commands.test.ts` (local runner: `entries list --status draft` with a reader key), `worker/test/mcp.test.ts` (`list_entries`, `get_stats` with `status` from a non-staff caller cannot happen over MCP for readers; test a contributor's `status: "all"` passes)

**Interfaces:**
- Produces: `assertCanAskStatus(ctx, c, status)`.

Rules: spec 4, texts exact. `status` absent or `published` always passes. Otherwise, by the read role in `c` (`readRoleIn`), staff passes; else:
- no key (`ctx.role === "public"` and no user): `401 unauthorized` `status=${s} needs a key with the contributor role or above in "${c}"`, hint `Without a key you read published entries only. Leave status out, or send a key.`
- else `403 forbidden` `Drafts are not visible to you in "${c}", so status=${s} cannot be used`, hint `${prefix}: you read published entries only, and whether drafts exist is not shown to you. Leave status out, or ask the people who work in "${c}".` where `prefix` is `Your role in "${c}" is reader` (role reader), `You have no role in "${c}"` (no role there), or `A submitter key reads what a visitor reads` (submitter). (Ruling: the submitter's sentence replaces the prefix before the colon.)
- The collection lookup comes first, so an invisible private collection stays `404 Collection "<c>" not found`.

- [ ] **Step 1: Write the failing tests:** `status-refusal.test.ts` over `app.request`: visitor `GET /api/news?status=draft` → 401 with the texts; reader, submitter and a key with no role there → 403 with each hint on list and on `?stats=title&status=all`; `status=published` passes for all; contributor `status=draft` passes; a reader on an invisible private collection → 404. CLI: `entries list news --status draft` with a reader profile prints the 403 message.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.** Confirm no internal caller (embed, feeds, render, PHP endpoint, `present.ts` collection reads) passes a non-published status for a public context.
- [ ] **Step 4: Run** the new file, `feed.test.ts`, `render-endpoint.test.ts`, `site-render.test.ts`, `http.test.ts`, `stats.test.ts`, the CLI file (after `npm run build:worker`), and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: status=draft, pending or all is refused for callers who read no drafts`.

---

### Task 7: A private file opens for those who read an entry holding it

**Files:**
- Modify: `worker/src/core/media-access.ts` (`mediaOpenSql` per spec 3 SQL; option `preview` renamed `held`), `worker/src/core/present.ts` (the preview grant and the shown entry's own private ids go through `held`), every caller of `mediaOpenSql({ preview })`
- Test: `worker/test/media-private-holders.test.ts` (new); existing private-media tests whose expectations change (`media-private-read.test.ts`, `media-private-serve.test.ts`, `media-private-staff.test.ts`, `media-access.test.ts`)

**Interfaces:**
- Consumes: Task 3 contexts, Task 4 contributor rule.
- Produces: `mediaOpenSql(ctx, { alias, held, min })`.

Rules: spec 3 "Rule" and "Where it applies".
- Bands from `collectionsSql`: editor set; contributor band = contributor set and not editor set; reader band = reader set and not contributor set (compose the conditions; every collection term keeps `IN (SELECT name FROM collections WHERE deleted_at IS NULL ...)`). `:me` = `ctx.user?.id ?? null`; `:now` = `ctx.now().toISOString()`. A submitter and the public get only public files and `held`. `min: "editor"` (prune) is the editor set only, unchanged.
- `held: { collection, ids }` is the former preview term: `(m.collection = ? AND m.id IN (SELECT value FROM json_each(?)))`. `present.ts` passes, for a live entry (or list page) the caller is shown, the private ids its data mentions (with any preview grant): the entry is readable and holds them, so no extra query. Files of other entries (references, embeds) are checked by the rule.
- Signed links are not checked on open (unchanged).

- [ ] **Step 1: Write the failing tests** (`media-private-holders.test.ts`): collection `minutes` (`public: false`), reader `r` (`{"*":"reader"}`), contributors `c1`, `c2`, editor `ed`, a submitter. Files: `fPub` held by a published entry, `fDraft` held only by `ed`'s draft, `fSched` by a scheduled entry, `fExp` by an expired entry, `fRev` held only by a revision, `fTrash` only by a trashed entry, `fC1` held by `c1`'s draft, `fUp` uploaded by `c2` and held by nothing.
  - `a reader opens only files held by a live published entry` on `GET /media/<id>/<name>` with a bearer key, `media get`, `media list`, versions, `media url`; `fDraft`, `fSched`, `fExp`, `fRev`, `fTrash` answer as missing.
  - `a contributor opens files of its own drafts and of published entries, and its own unheld upload`: `c1` opens `fPub`, `fC1`, not `fUp`; `c2` opens `fUp`, not `fC1`.
  - `an editor opens every file; a submitter none`.
  - `the entry answer's url of a private file needs no extra statement` (count statements as `round-trips.test.ts` does for one `getEntry` of an entry holding two private files).
  - `a preview still opens its entry's files`.
  - `unpublishing the only holder closes the file for a reader; a link made before still opens` (Review Focus).
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement**; update existing tests that pinned "a reader opens every file of the collection".
- [ ] **Step 4: Run** the new file, every `media-private-*.test.ts`, `media-access.test.ts`, `media.test.ts`, `trash.test.ts`, `present.test.ts`, `preview.test.ts`, `media-usage.test.ts`, `round-trips.test.ts`, `rows-read.test.ts`, and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: private files open for editors, the uploader, and readers of an entry holding them`.

---

### Task 8: A write may add only private files the writer may open

**Files:**
- Modify: `worker/src/core/media-access.ts` (`hiddenMedia` options `collection` and `adding`; `assertAddableMedia`; `MEDIA_NOT_FOUND`), `worker/src/core/write-plan.ts` (the missing-media issue uses `MEDIA_NOT_FOUND`), `worker/src/core/entries.ts` (create, update, `PUT` single, revision restore call `assertAddableMedia` before the write batch), `worker/src/core/batch.ts` (one `assertAddableMedia` call for all items)
- Test: `worker/test/media-private-holders.test.ts` (extend), tests pinning the old message (`grep -rn "or private to another collection)" worker/test cli/test`)

**Interfaces:**
- Consumes: Task 7 `mediaOpenSql`.
- Produces: `assertAddableMedia`, `MEDIA_NOT_FOUND`, `hiddenMedia(ctx, ids, { collection, adding })`.

Rules: spec 3 "Learning an id must not open a file".
- New ids = ids found by `MEDIA_ID_IN_TEXT` (move or export it from `media-usage.ts`; one regex) in `JSON.stringify(after)` minus those in `JSON.stringify(before)` minus those in `JSON.stringify` of every field `default` of the collection (Ruling: an id named by any field default is exempt). No new ids → no query.
- `hiddenMedia(ctx, ids, { collection: c.name, adding: true })`: ids of media (live or trashed) private to `c.name` that the caller may not open, where `adding` also counts the caller's own uploads as openable (`OR m.created_by = :me`): so a submitter may add only the files it uploaded. One query.
- A hidden id is `422 validation_failed` with one issue per field that mentions it: `{ path: "<item path>data.<field>", message: MEDIA_NOT_FOUND, expected: "a public media id, or one private to this collection", received: id }`; for a batch, use the item paths the batch already uses for issues.
- `MEDIA_NOT_FOUND` replaces the old write-plan message for every caller (the import message in `transfer.ts` stays).

- [ ] **Step 1: Write the failing tests:** `a contributor cannot put another's private file id into its own draft` (field, a `multiple` list item, a Markdown link: each `validation_failed` with `MEDIA_NOT_FOUND`) on create, update, `PUT` single, batch and revision restore; `an id already stored is kept on update`; `an id moved from a field into a Markdown link of the same entry is kept` (Review Focus); `an id from a field default is exempt`; `a submitter's draft may name its own upload but not another's`; `an editor adds any file of its collection`; the message text everywhere a missing media id is reported.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the touched files plus `media-forms.test.ts`, `submitter.test.ts`, `batch.test.ts`, `revisions.test.ts`, `entries.test.ts`, `round-trips.test.ts`, and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: a write adds a private file only if the writer may open it`.

---

### Task 9: Activity log — contributor rows by target, own rows for everyone, readers read the log

**Files:**
- Modify: `worker/src/core/activity.ts` (`listActivity` and its doc comment)
- Test: `worker/test/activity-own.test.ts` (new), `worker/test/activity.test.ts`, `worker/test/activity-people.test.ts`, `worker/test/activity-content.test.ts`, `worker/test/http.test.ts` (reader `200`)

**Interfaces:**
- Consumes: `collectionsAtLeast`, `mediaOpenSql` (Task 7).

Rules: spec 2 "Activity log for a contributor" and spec 5.
- Gate: no key → `401`; a submitter → the current `403` (assertStaff's text); every other key reads the log.
- Own term (numbered parameter `:me`): `((a.target_type = 'key' AND a.target_id IN (SELECT id FROM keys WHERE user_id = :me)) OR (a.target_type = 'user' AND a.target_id = :me))`. An admin's root key is unchanged. A manager (and an admin's child key): key rows outside the reach are shown when own. Everyone else: the own term is one more `OR` in the walk, or one more union branch.
- Ruling: on own rows, `keyId` and `connection` are shown only when the acting key is one of the caller's own keys: `CASE WHEN a.key_id IN (SELECT id FROM keys WHERE user_id = :me) THEN a.key_id END` (likewise `connection`), so a row about my key written by an admin's key never names the admin's key. Managers keep their reach rule and add this case.
- Contributor band (contributor set minus editor set): a row of such a collection is visible when `a.user_id = :me`, or `a.target_type = 'collection'`, or an entry row whose entry exists (live or trashed) and `status = 'published' OR created_by = :me`, or a media row whose file exists and `mediaOpenSql(ctx, { alias: "m" })` opens. Apply it in the walk and in each per-collection branch of the band.
- A reader (no contributor set) reads only own rows. The compound limit (`unionAll`) and D1's 100 binds hold.

- [ ] **Step 1: Write the failing tests** (`activity-own.test.ts`):
  - `a reader reads its own key.redeem, key.rotate and user.update rows (200) and nothing else`, with `keyId` on its own rotate and none on the `user.update` an admin wrote.
  - `a contributor sees rows of its own drafts and published entries, not another's draft or its file`: in `inbox`, `c1` sees `c2`'s entry rows only after publish; sees `collection.update` rows; does not see `c2`'s `media.create` of a file only `c2`'s draft holds; sees its own rows of an entry deleted for good, `c2` does not.
  - `a delegate reads its child key's key.refuse with keyId` (a child key with an IP rule refused once: insert via `assertKeyPlace` with a `waitUntil` that awaits).
  - `an admin's app key reads rows about the admin's own keys`.
  - `a manager reads own key rows of its own keys beyond its reach rule` (a manager's own key rows were in reach already: assert unchanged, and that an admin's key rows stay hidden).
  - `a submitter is 403; no key is 401`.
  - `the branches stay within the compound limit` for a contributor table of 12 named collections plus delegate and own branches.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** every `activity*.test.ts`, `http.test.ts`, `mcp.test.ts`, `query-plans.test.ts`, `delegation.test.ts`, and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: the log shows each caller's own key and user rows; contributor rows follow their target`.

---

### Task 10: Child keys with a narrower table

**Files:**
- Modify: `worker/src/core/keys.ts` (`createChildKey` takes `roles`; INSERT `roles`; `key.create` detail `roles` when given; `KeyInfo.roles: RoleTable | null` read from `k.roles`; refusing `roles` on `createKey` and invitations), `worker/src/http/routes.ts` (`POST /api/keys` body takes `roles`; `POST /api/users/<u>/keys` refuses it), `worker/src/mcp/server.ts` (`create_child_key` input `roles`), `cli/src/commands/keys.ts` (`keys create --child --label <app> --roles <table>` via `parseRolesArg`; `--roles` without `--child` is refused client-side with the same hint; `keys list` gains a `roles` column, `formatRolesArg` or `-`; `KeyInfo.roles`)
- Test: `worker/test/child-key-roles.test.ts` (new), `worker/test/own-keys.test.ts`, `worker/test/strict-bodies.test.ts`, `cli/test/commands.test.ts` (or the keys CLI test file), MCP snapshots

**Interfaces:**
- Consumes: `checkedKeyRoles`, `expandTable`, `widerKeys` (Task 1), `ctx.user.roles` / `ctx.user.restricted` (Task 3; effective table enforcement already works from Task 3).

Rules: spec 6 "Surfaces", "Valid tables and the bound", "Answers and log".
- `roles` absent or `null` → no own table (as today). Else `checkedKeyRoles(roles)`, then `widerKeys(expandTable(child, ctx.user.restricted).table, ctx.user.roles)` must be empty, else `403 forbidden` `A child key gets no more than you have`, hint `Wider than yours in: ${list}. Give a lower role there, or leave roles out for your own rights.` with `list` formatted exactly as `assertGrantable` formats it (`payroll (reader; you are visitor)`; reuse its formatter).
- Stored as `rolesJson(table)`.
- `roles` on `POST /api/users/<u>/keys`, invitations (`invitation: true`), MCP `invite_user`, CLI `keys create <user> --roles`: `422`, the unknown-property refusal the strict bodies give, with hint `roles narrow only a child key (keys create --child --roles); a user's table is set with users update.`

- [ ] **Step 1: Write the failing tests:**
  - `a child key with --roles reader reads, cannot write, cannot use /mcp and cannot invite` (real keys over HTTP).
  - `a wider child table is refused with the hint`: named key (`{"*":"reader","payroll":"reader"}` under `{"*":"editor","payroll":"visitor"}` → hint `Wider than yours in: payroll (reader; you are visitor). Give a lower role there, or leave roles out for your own rights.`), a `"*"` against a parent without `"*"`, a restricted collection the parent does not name.
  - `a manager's child key may take {"*":"editor"}`.
  - `invalid child tables are 422` (`{"*":"manager"}` → issue `roles.*` with `a child key's table takes reader, contributor, editor and visitor`).
  - `roles on a plain key or an invitation is refused` (HTTP and MCP `invite_user`) with the hint.
  - `keys list and KeyInfo show roles; key.create detail has roles` (and none when absent).
  - MCP `create_child_key` with `roles` creates the narrowed key.
  - CLI: `keys create --child --label report --roles reader` sends `{label, roles: {"*":"reader"}}`; `keys create sato --roles reader` throws the hint; `keys list` prints `reader` / `-` in `roles`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement**; update MCP snapshots (`-u`) and confirm only `create_child_key` changes.
- [ ] **Step 4: Run** the touched files plus `mcp-keys.test.ts`, `keys.test.ts`, `child-key-cap.test.ts`, `key-where.test.ts`, the CLI file (after `npm run build:worker`), and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: child keys with a narrower role table`.

---

### Task 11: Reader invitations and the server's small fixes

**Files:**
- Modify: `worker/src/core/keys.ts` (`assertInvitable`), `worker/src/core/handover.ts` (the reader's note), `worker/src/core/invitations.ts` and/or `worker/src/oauth/routes.ts` (sign-in page refusal hint), `worker/src/core/key-auth.ts` (8a), `worker/src/core/access.ts` (8b), the media `not_found` hint's home (8c; find it with `grep -rn "See the media you may open" worker/src`), `worker/src/core/media-delete.ts` (8d), `worker/src/core/entries.ts` (8g: `draftRefWarnings` only when the written entry's collection is public), `cli/src/commands/keys.ts` (the client-side reader refusal removed)
- Test: `worker/test/invitations.test.ts`, `worker/test/oauth.test.ts`, `worker/test/hints-cli-names.test.ts`, `worker/test/media-permissions.test.ts`, `worker/test/entries.test.ts`, `cli/test/handover.test.ts`, existing tests pinning old texts

Rules: spec 7 and spec 8 rows a, b, c, d, f, g. Texts exact from the spec, with these rulings:
- 8f: `A submitter gets a key, not an invitation: femtocms keys create ${name} makes one for the form's server.` (`<name>` filled with the user's name). The submitter refusal message is unchanged.
- Sign-in page hint for a reader's ticket: `Exchange it in a terminal (npx femtocms login --url ${ctx.origin} --key <invitation>) or with POST /api/keys/redeem.` (`<site>` filled with the site URL; `<invitation>` stays.) The ticket is not burned (unchanged).
- 7: who manages a reader-only user is unchanged (an admin): a manager or delegate inviting one is still refused by reach.
- 8c: for staff the full hint; for a caller without the media list (a reader) drop the first sentence.
- 8d: only when every mention is in revisions or trashed entries; mixed mentions keep the current hint.

- [ ] **Step 1: Write the failing tests:** `an admin invites a table of readers only` (`keys create audit --invite` equivalent in core; the note has no MCP connector line and has the reader role line `Readers read published entries, in collections that are not public too, through the CLI or the HTTP API; a read key cannot use MCP.`; `redeemInvitation` exchanges it); `a manager and a delegate are still refused by reach`; `a submitter is refused with the new hint`; `the sign-in page refuses a reader's ticket without burning it, with the hint`; one test per hint a, b, c (staff and reader forms), d; `no "which the public cannot see" warning in a public: false collection, still in a public one`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the touched files, `cli/test/handover.test.ts` (after `npm run build:worker`), and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat: reader invitations; hints that name the right actor and step`.

---

### Task 12: CLI small fixes

**Files:**
- Modify: the CLI's error presentation (find where `FemtoError` answers are printed: `grep -rn "hint" cli/src/client.ts cli/src/output.ts cli/src/index.ts`), `cli/src/commands/media.ts` (`storedText` for a private upload), `cli/src/commands/keys.ts` (`stateOf`, `--invite --json`)
- Test: `cli/test/commands.test.ts`, `cli/test/client.test.ts`, the keys and media CLI tests

Rules: spec 8 rows e, h, i, j, texts exact.
- e: a `401` whose message is `Invalid API key` prints, in every command (`login` too), the hint `Check that you copied the whole key (fcms_ and 32 letters and digits). A revoked key cannot be used: ask whoever gave it to you for a new invitation.` in place of the server's hint (the server's hint stays for HTTP). JSON output (`--json`) carries the same replaced hint (Ruling: one presentation for both).
- h: a private upload prints `Uploaded: ${id} (version ${v}, private to ${c})` then a line `A link that ends: femtocms media url ${id}` and never the signed URL; `--json` prints the API answer unchanged; public uploads unchanged.
- i: state `expired` for an unrevoked key whose `expired` is true, checked after `revoked`, `invited` and `invite expired`.
- j: `keys create --invite --json` prints `{ info, invitation, ticket }`, `ticket` the `fcmsi_…` text (tests assert the shape with a regex, never print it).

- [ ] **Step 1: Write the failing tests** for e (two commands and `login`), h (private and public, human and `--json`), i, j.
- [ ] **Step 2: Run** (after `npm run build:worker`) — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the CLI test files and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat(cli): key hint on 401, private upload output, expired state, invitation ticket in JSON`.

---

### Task 13: MCP instructions and docs

**Files:**
- Modify: `worker/src/mcp/instructions.ts`, `docs/reference.md`, `README.md`, `cli/src/commands/guide.ts`
- Test: `worker/test/mcp.test.ts` (instructions), `cli/test/guide.test.ts`, MCP snapshots if instructions are snapshotted

Rules: spec "MCP instructions" (item 1), "Docs" (reference, README, MCP, guide.ts), and item 8's "Docs" list, texts exact:
- Admin build note: `A collection with restricted: true is closed to "*": only users whose roles name it, managers and admins reach it. Create a department's private collection with restricted: true, then name it in the roles of the people who work in it.`
- Contributor read line: `- read published entries and the drafts you created; drafts of others are not shown to you`.
- The publish-in-private line for publishers, the delegate's never-wider line (`Your "*" and your none entries count too: an invitee's "*" must keep your none entries (payroll=visitor), and restricted collections must be named in both tables.`), and "Your roles" from the effective table.
- reference.md: every section the spec's Docs list names, including the Decided owner answers (restricted defaults to false; managers and delegates do not manage reader-only users; own `user.*` rows; balances count every line: `a balance counts every line; a reader or contributor sees only the lines it may list`; key tables only on child keys), database version 20, the visibility table of the log, the "Be invited" row.
- README: the use-case row gains "and keeps its own collections closed" and "an inbox that only HR reads".
- guide.ts: the User-Agent line in `guide form`.

- [ ] **Step 1: Write the failing tests:** instructions for an admin contain the restricted line; a contributor's contain the read line; a delegate's contain the never-wider line; `guide form` contains the User-Agent line.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** the instruction texts and docs; update snapshots and read the diff.
- [ ] **Step 4: Run** `mcp.test.ts`, `mcp-snapshots.test.ts`, `cli/test/guide.test.ts`, and `npm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** `docs: 0.37.0 fences in the reference, README, guide and MCP instructions`.

---

### Task 14: CHANGELOG, upgrade notes, version 0.37.0 and the full gate

**Files:**
- Modify: `CHANGELOG.md`, `cli/assets/upgrade-notes.json`, `package.json`, `package-lock.json` (both version fields), `cli/test/deploy.test.ts` (and any other test pinning `0.36.1`: `grep -rln "0\.36\.1" --exclude-dir=node_modules --exclude-dir=.git .`)

Rules: CHANGELOG `## 0.37.0 (2026-12-21)` in the house style (a paragraph, then `### Action needed` from the spec's draft with this plan's rulings applied, `### Added`, `### Changed`, `### Decisions` listing the five owner answers and the rulings that change behavior), database version 20. Upgrade notes: one entry per Action-needed bullet, `"version": "0.37.0"`, `render` and `php` false.

- [ ] **Step 1: Write** CHANGELOG and upgrade notes; bump versions; update pinned tests.
- [ ] **Step 2: Run the full gate** `npm run build:worker && npm run typecheck && npm test && npm run build > <scratch>/gate.log 2>&1` and read the tail — expect every test file to pass.
- [ ] **Step 3: Commit** `chore: 0.37.0 (fences), CHANGELOG, upgrade notes`.
