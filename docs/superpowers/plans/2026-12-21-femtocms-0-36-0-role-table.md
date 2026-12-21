# femtocms 0.36.0 Role Table and Delegated Invites Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each user has one role table (`roles`: a role per collection plus `"*"`) in place of the role and scope pair, every rule asks "the role in this collection", and a user with `canInvite` (a delegate) adds and manages their own invitees, never wider than themselves, one level deep (an admin may make an invitee independent). Database version 19, version 0.36.0.

**Architecture:** The pure helpers (validation, lookup, ranking, the "no wider" comparison, the CLI short form, prose) live in `worker/src/core/roles.ts`, which the CLI imports. `worker/src/core/role-table.ts` replaces `scope.ts` as the one hub that turns a `Ctx` into "role in collection" answers and SQL filters; `access.ts` keeps every gate and asks the hub. `ctx.role` stays and becomes the strongest role of the table, so every gate that names no collection is unchanged. Storage is one JSON column on `users` read by the same authentication statement, so no request reads more of D1. The tasks first move every check onto tables built from today's columns (no visible change, every scope test still passes), then switch storage and inputs, then add delegation, MCP, CLI and docs.

**Tech Stack:** TypeScript, Cloudflare Workers + D1 (SQLite JSON1), Hono, `@modelcontextprotocol/sdk` + zod 4, vitest (pool-workers project for `worker/test`, node project for `cli/test`), commander 15.

**Spec:** `docs/superpowers/specs/2026-12-21-femtocms-0-36-0-role-table-design.md` (read the sections a task names; quoted texts in it are exact copy).

## Global Constraints

- Work only in `/Users/tomotakayajima/Desktop/yjm/git/femtocms/.worktrees/role0360` (branch `role0360`). Never merge, push, tag, publish, deploy, or touch a Cloudflare account. Never use bare `git stash`. Never print keys or tickets.
- Every commit message ends with a blank line then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- "It must stay very small: remove before adding, one rule set for the CLI, the HTTP API and MCP, never silently ignore mistaken input, and refinement over compatibility before 1.0." No aliases or shims; delete what becomes dead (`scope.ts`, `checkedRole`, `checkedCollections`, `assertScopeFitsRole`, `SCOPED_ROLES`, `MANAGER_ROLES`, `canManageRole`, `users set-role`/`set-collections`/`rename`).
- "The principle of delegation is the same as for child keys: **never wider than the creator.**"
- "Database version 19, migration `0017_v19.sql`." `users` is rebuilt "the way `0010_v12.sql` rebuilt it (the same `defer_foreign_keys` handling and the same comments about why; never rename the old table first)".
- "**no extra D1 read on any request**": the existing round-trip counts in `worker/test/round-trips.test.ts` do not change.
- "**Stored form:** `"*"` first, then names sorted, as compact JSON (`{"*":"reader","news":"editor"}`, what `JSON.stringify` and SQLite's `json_object` both write). The code writes this form, and equality guards compare the text that was read."
- Invalid tables are "`validation_failed` on `roles`, and every issue names its key as `roles.<key>`".
- Refusal messages and hints are copied from the spec's Refusals table and Independent invitees section, word for word.
- "Rows written before 0.36.0 keep `role` and `collections` (the log is never rewritten)."
- `ctx.role` is the strongest role of the table (`topRole`). A context without a user (internal: cron, preview, render) answers every hub question with `ctx.role` for every collection.
- Words: "data" not "db", "HTTP API" not REST, "database version".
- Docs (reference, README), CHANGELOG, upgrade notes and version only in Tasks 11 and 12.
- Run `npm run build:worker` before any `cli/test` file that uses the local runner. Single test file: `npx vitest run <path>`. Snapshots: `npx vitest run worker/test/mcp-snapshots.test.ts -u`, then read the diff. The full gate (Task 12 only, output redirected to a file, read the tail): `npm run build:worker && npm run typecheck && npm test && npm run build`. Known noise: ~26 "Network connection lost" lines and workerd warnings from raw non-ASCII header tests.

## Review Focus

- **A table stored in another key order.** An import file or an MCP argument with keys in any order must be stored canonically, or every guarded write for that user (`AND roles = ?`) and every write of a delegate (`d.roles = ?`) is refused forever as "changed while this ran". Expected: always stored as `rolesJson`, and the write works. Tests: Task 4 `import stores a table given in reverse key order canonically, and the user can then be updated`; Task 5 `a delegate whose own table was stored by import invites`.
- **Contexts without a user.** Preview tokens, the cron webhook, site render and other internal reads build `createCtx(env, origin, "admin" | "public")` with no user. Expected: full access for the internal admin, visitor access for public. Test: Task 2 `a context without a user answers with its own role everywhere`.
- **Collections the table names before they exist, and collections made later.** `{ "*": "reader", payroll: "visitor" }` written before `payroll` exists must hide `payroll` once it is created, and `"*"` must reach collections made after the table. Test: Task 2 `a visitor entry applies to a collection created after the table, and "*" reaches new collections`.
- **Submitter tables with active keys.** Changing which collections a submitter writes to is not a change to or from submitter and keeps its keys; submitter to a staff table (or back) with an active key is refused. Test: Task 4 `a submitter's collections change with active keys; a change to or from submitter is refused while it has keys`.
- **The owner.** The owner's table cannot change, the owner cannot get `canInvite` (admin kind), and `invitedBy: null` on the owner changes nothing. Tests: Task 4 `the owner's table cannot change`; Task 5 `canInvite is refused on the owner`; Task 7 `invitedBy null on a user without one changes and logs nothing`.

---

## File map

| File | Responsibility after 0.36.0 | Tasks |
|---|---|---|
| `worker/src/core/roles.ts` | Pure: role names, `RoleTable`, validation, lookup, rank, wider, reach, CLI short form, prose | 1, 4, 10 |
| `worker/src/core/role-table.ts` (replaces `scope.ts`) | `Ctx` to role in a collection, collection sets and their SQL, public media role | 2, 3, 9 |
| `worker/src/core/access.ts` | Every gate: content, media, people callers, delegates | 2, 3, 5 |
| `worker/src/core/context.ts`, `key-auth.ts`, `http/auth.ts` | `CallerUser { roles, canInvite }`, auth statement | 2, 4 |
| `worker/src/core/users.ts` | Users on tables, reach (admin, manager, delegate), `canInvite`, independence, `widerInvitees` | 4, 5, 7 |
| `worker/src/core/keys.ts`, `invitations.ts` | Keys and invitations on tables; delegate paths | 4, 6 |
| `worker/src/core/transfer.ts` | Export and import of the new user shape, reading 0.35 files | 4 |
| `worker/src/core/activity.ts` | Staff view by collection set; manager reach on tables; delegate branch | 3, 4, 8 |
| `worker/migrations/0017_v19.sql`, `core/schema.ts`, `core/key-format.ts` (`bootstrapSql`) | Database version 19 | 4 |
| `worker/src/mcp/server.ts`, `mcp/instructions.ts` | Rights, cache key, instructions, people tools | 2, 4, 9 |
| `worker/src/http/routes.ts` | User bodies, people-caller gate | 2, 4, 5, 7 |
| `cli/src/commands/users.ts`, `keys.ts`, `php.ts`, `guide.ts`, `admin.ts` | `--roles`, `users update`, hints | 4, 10 |
| `docs/reference.md`, `README.md`, `CHANGELOG.md`, `cli/assets/upgrade-notes.json`, `package.json` | Docs and release | 11, 12 |

## Shared interfaces (defined in Task 1 and Task 2; later tasks use these names exactly)

```ts
// worker/src/core/roles.ts (pure)
export type TableRole = "admin" | "manager" | "editor" | "contributor" | "reader" | "visitor" | "submitter";
export type RoleTable = Readonly<Record<string, TableRole>>;          // keys: "*" or collection names
export const ROLE_TABLE_MAX = 100;                                    // named entries
export const ROLES_MOVED_HINT = 'role and collections became one table in 0.36.0: {"roles": {"*": "editor"}} or {"roles": {"news": "editor"}}';
export function checkedRoles(input: unknown): RoleTable;              // FemtoError validation_failed, issues on "roles" / "roles.<key>"
export function rolesJson(table: RoleTable): string;                  // canonical stored text
export function legacyTable(role: UserRole, collections: readonly string[] | null): RoleTable;
export function roleOf(table: RoleTable, collection: string): Role;   // table[c] ?? table["*"]; missing or "visitor" -> "public"
export function topRole(table: RoleTable): UserRole;
export function roleRank(role: Role | TableRole): number;             // public, visitor, submitter 0; reader 1; contributor 2; editor 3; manager 4; admin 5
export function publicMediaRoleOf(table: RoleTable): "editor" | "contributor" | null;
export interface Wider { key: string; invitee: Role; delegate: Role }
export function widerKeys(invitee: RoleTable, delegate: RoleTable): Wider[];   // "*" first, then names sorted
export function inManagerReach(target: { id: string; roles: RoleTable }): boolean;
export function canManageUser(
  actor: { id: string; roles: RoleTable; canInvite: boolean; childKey?: boolean },
  target: { id: string; roles: RoleTable; invitedBy: string | null },
): boolean;
export function canInviteProblem(table: RoleTable): string | null;   // why this kind cannot hold canInvite, or null
export function parseRolesArg(text: string): Record<string, string>; // CLI short form; throws Error
export function formatRolesArg(table: RoleTable): string;
export function describeRoles(table: RoleTable): string;

// worker/src/core/role-table.ts
export function roleIn(ctx: Ctx, collection: string): Role;
export function readRoleIn(ctx: Ctx, collection: string): Role;       // submitter -> "public"
export function assertRoleIn(ctx: Ctx, collection: string): void;
export type CollectionSet = { all: true; except: string[] } | { all: false; only: string[] };   // names sorted
export function collectionsAtLeast(ctx: Ctx, min: "reader" | "contributor" | "editor"): CollectionSet;
export function collectionsSql(ctx: Ctx, min: "reader" | "contributor" | "editor", column: string): { sql: string; binds: unknown[] };
export function publicMediaRole(ctx: Ctx): "editor" | "contributor" | null;

// worker/src/core/context.ts
export interface CallerUser { id: string; name: string; role: UserRole; roles: RoleTable; canInvite: boolean }
export function createCtx(env: Env, origin: string, role: Role,
  user?: { id: string; name: string; roles?: RoleTable; canInvite?: boolean }, key?: CallerKey): Ctx;
  // roles defaults to { "*": role } (internal and test contexts only); canInvite to false
```

---

### Task 1: Pure role-table helpers

**Model:** mid-tier OK.
**Spec:** The role table; Delegated invites (the bound); Who manages whom; Surfaces > CLI (short form).

**Files:**
- Modify: `worker/src/core/roles.ts` (add the Task 1 block of Shared interfaces; keep every existing export for now)
- Test: `worker/test/roles.test.ts` (new)

**Interfaces:**
- Consumes: `FemtoError`, `invalid` from `errors.ts`; `COLLECTION_NAME_RE` from `ids.ts` (both pure).
- Produces: everything under `roles.ts` in Shared interfaces.

- [ ] **Step 1: Write the failing tests** in `worker/test/roles.test.ts`:

```ts
describe("checkedRoles", () => {
  it("accepts every valid shape and returns its entries", () => {
    for (const t of [{ "*": "admin" }, { "*": "manager" }, { inquiries: "submitter" }, { news: "editor", column: "editor" },
      { "*": "editor" }, { "*": "reader", news: "editor" }, { "*": "editor", payroll: "reader" },
      { "*": "reader", payroll: "visitor" }, { "*": "editor", news: "editor" }]) expect(checkedRoles(t)).toEqual(t);
  });
  it("refuses each invalid shape with an issue on the key", () => {
    const path = (input: unknown) => { try { checkedRoles(input); } catch (e) { return (e as FemtoError).issues!.map((i) => i.path); } };
    expect(path({})).toEqual(["roles"]); expect(path([])).toEqual(["roles"]); expect(path("editor")).toEqual(["roles"]); expect(path(null)).toEqual(["roles"]);
    expect(path({ "*": "admin", news: "editor" })).toEqual(["roles.news"]);
    expect(path({ "*": "manager", news: "reader" })).toEqual(["roles.news"]);
    expect(path({ news: "admin" })).toEqual(["roles.news"]);
    expect(path({ "*": "submitter" })).toEqual(["roles.*"]);
    expect(path({ inquiries: "submitter", news: "reader" })).toEqual(["roles.news"]);
    expect(path({ news: "visitor" })).toEqual(["roles.news"]);
    expect(path({ "*": "visitor" })).toEqual(["roles.*"]);
    expect(path({ News: "editor" })).toEqual(["roles.News"]);
    expect(path({ news: "owner" })).toEqual(["roles.news"]);
    expect(path(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`c${i}`, "reader"])))).toEqual(["roles"]);
  });
});
it("rolesJson writes '*' first, then names sorted, compact", () => {
  expect(rolesJson({ news: "editor", "*": "reader", column: "contributor" })).toBe('{"*":"reader","column":"contributor","news":"editor"}');
});
it("legacyTable maps role and collections as the migration does", () => {
  expect(legacyTable("editor", null)).toEqual({ "*": "editor" });
  expect(rolesJson(legacyTable("editor", ["news", "events"]))).toBe('{"events":"editor","news":"editor"}');
  expect(legacyTable("submitter", ["inquiries"])).toEqual({ inquiries: "submitter" });
});
it("roleOf: a named entry wins over '*', visitor and no entry read as public", () => {
  const t = { "*": "reader", news: "editor", payroll: "visitor" } as const;
  expect([roleOf(t, "news"), roleOf(t, "column"), roleOf(t, "payroll"), roleOf({ news: "editor" }, "column")]).toEqual(["editor", "reader", "public", "public"]);
});
it("topRole and roleRank", () => {
  expect(topRole({ "*": "reader", news: "editor" })).toBe("editor");
  expect(topRole({ inquiries: "submitter" })).toBe("submitter");
  expect(topRole({ "*": "reader", payroll: "visitor" })).toBe("reader");
  expect(["public", "visitor", "submitter", "reader", "contributor", "editor", "manager", "admin"].map((r) => roleRank(r as Role))).toEqual([0, 0, 0, 1, 2, 3, 4, 5]);
});
it("publicMediaRoleOf: editor only with '*' editor or above", () => {
  expect([{ "*": "editor" }, { "*": "manager" }, { "*": "editor", payroll: "reader" }, { "*": "contributor", news: "editor" }, { news: "editor" }, { "*": "reader" }, { inquiries: "submitter" }]
    .map((t) => publicMediaRoleOf(t as RoleTable))).toEqual(["editor", "editor", "editor", "contributor", "contributor", null, null]);
});
it("widerKeys compares over the union of keys plus '*'", () => {
  const d = { news: "editor", column: "contributor" } as const;
  expect(widerKeys({ news: "editor" }, d)).toEqual([]);
  expect(widerKeys({ news: "editor", column: "editor" }, d)).toEqual([{ key: "column", invitee: "editor", delegate: "contributor" }]);
  expect(widerKeys({ "*": "reader", news: "contributor" }, { news: "editor" })).toEqual([{ key: "*", invitee: "reader", delegate: "public" }]);
  expect(widerKeys({ "*": "reader" }, { "*": "editor", payroll: "visitor" })).toEqual([{ key: "payroll", invitee: "reader", delegate: "public" }]);
  expect(widerKeys({ "*": "reader", payroll: "visitor" }, { "*": "editor", payroll: "visitor" })).toEqual([]);
});
it("inManagerReach and canManageUser", () => {
  const u = (roles: RoleTable, invitedBy: string | null = null, id = "u_x") => ({ id, roles, invitedBy });
  expect([{ "*": "manager" }, { "*": "reader", news: "editor" }, { "*": "reader" }, { "*": "reader", payroll: "visitor" }, { inquiries: "submitter" }, { "*": "admin" }]
    .map((t) => inManagerReach(u(t as RoleTable)))).toEqual([true, true, false, false, false, false]);
  expect(inManagerReach(u({ "*": "admin" }, null, "u_owner"))).toBe(false);
  const admin = { id: "u_a", roles: { "*": "admin" } as RoleTable, canInvite: false };
  expect(canManageUser(admin, u({ "*": "reader" }))).toBe(true);
  expect(canManageUser({ ...admin, childKey: true }, u({ "*": "reader" }))).toBe(false);
  const delegate = { id: "u_d", roles: { news: "editor" } as RoleTable, canInvite: true };
  expect(canManageUser(delegate, u({ news: "editor" }, "u_d"))).toBe(true);
  expect(canManageUser(delegate, u({ news: "editor" }, "u_other"))).toBe(false);
  expect(canManageUser({ ...delegate, canInvite: false }, u({ news: "editor" }, "u_d"))).toBe(false);
});
it("canInviteProblem refuses managers, admins, submitters and readers-only tables", () => {
  expect([{ "*": "manager" }, { "*": "admin" }, { inquiries: "submitter" }, { "*": "reader" }, { news: "contributor" }]
    .map((t) => canInviteProblem(t as RoleTable) === null)).toEqual([false, false, false, false, true]);
});
it("parseRolesArg and formatRolesArg", () => {
  expect(parseRolesArg("news=editor,column=editor")).toEqual({ news: "editor", column: "editor" });
  expect(parseRolesArg("reader, news = editor")).toEqual({ "*": "reader", news: "editor" });
  expect(parseRolesArg("*=reader")).toEqual({ "*": "reader" });
  expect(() => parseRolesArg("news=editor,news=reader")).toThrow(/"news" appears twice/);
  expect(() => parseRolesArg("reader,editor")).toThrow(/at most one bare role/);
  expect(() => parseRolesArg("reader,*=editor")).toThrow(/"\*" appears twice/);
  expect(() => parseRolesArg("")).toThrow(/--roles/);
  expect(() => parseRolesArg("news=")).toThrow(/empty/);
  expect(formatRolesArg({ news: "editor", "*": "reader", column: "editor" })).toBe("reader,column=editor,news=editor");
});
it("describeRoles names the table in prose", () => {
  expect(describeRoles({ "*": "editor" })).toBe("editor");
  expect(describeRoles({ news: "editor", column: "editor" })).toBe("editor in column and news");
  expect(describeRoles({ "*": "reader", news: "editor", payroll: "visitor" })).toBe("editor in news; reader in every other collection; none in payroll");
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/roles.test.ts` — expected FAIL (exports missing).
- [ ] **Step 3: Implement** the helpers in `roles.ts`. `checkedRoles` follows the spec's "Valid tables" (admin and manager only as exactly `{ "*": … }`; submitter only on 1 to 100 named keys; others 0 to 100 named plus optional `"*"`, at least one entry; `visitor` only as a named value beside a `"*"` of reader or above). Messages name the allowed shapes; the error hint is `A table is {"*": "admin"}, {"*": "manager"}, named collections set to "submitter", or named collections and an optional "*" set to reader, contributor or editor (visitor takes one collection out of "*").`. `parseRolesArg` messages: `--roles: "<key>" appears twice`, `--roles: give at most one bare role (it stands for "*")`, `--roles: give the roles, such as --roles editor or --roles news=editor,column=editor`, `--roles: "<entry>" has an empty name or role`. `describeRoles`: a table of only `"*"` is the role name; else named groups by rank (highest first; names sorted, joined `a, b and c`), then `<role> in every other collection`, then `none in <visitor names>`, joined by `; `. `canInviteProblem` messages: `a manager or admin cannot hold canInvite: they manage people already`, `a submitter cannot hold canInvite: it is a form's key`, `a table of readers only cannot hold canInvite: it is a service account`. `canManageUser`: admin without `childKey` any; manager or admin with `childKey` `inManagerReach`; `canInvite` `target.invitedBy === actor.id`; else false.
- [ ] **Step 4: Run** `npx vitest run worker/test/roles.test.ts` and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: pure role-table helpers (validation, lookup, rank, no-wider rule, CLI short form)`.

---

### Task 2: The hub, and every entry and collection check on the role in that collection

**Model:** top-tier (many call sites; refusal order matters).
**Spec:** How access asks "role in this collection" (the first table, rows `access.ts`, `assertStaff`, `entries.ts`, `write-plan.ts`…, `collections.ts`, `balance.ts`…); Refusals rows 1 and 2.

Storage does not change in this task: `key-auth.ts` builds the table from today's columns with `legacyTable`, so every existing test keeps its result. New per-collection tests use contexts (`userCtx` with a table).

**Files:**
- Create: `worker/src/core/role-table.ts` (Shared interfaces). In `worker/src/core/scope.ts`, delete `roleIn` (every caller moves to `role-table.ts` here) and rewrite the rest on the table, temporarily: `scopeOf(ctx)` = the named keys when the table has no `"*"`, else null (no user: null); `inScope` unchanged on top of it; `assertInScope` = `assertRoleIn`. File comment: `// Temporary: Task 3 removes inScope and assertInScope (media, trash, log), Task 9 removes scopeOf and this file (MCP).`
- Modify: `worker/src/core/context.ts` (`CallerUser`, `createCtx` per Shared interfaces), `worker/src/core/key-auth.ts` (`Caller.user` gains `roles: RoleTable; canInvite: false`, `role` = `topRole(roles)`), `worker/src/http/auth.ts` (passes them)
- Modify: `worker/src/core/access.ts` (`assertStaffIn`; the content asserts), `entries.ts`, `write-plan.ts`, `batch.ts`, `preview.ts`, `revisions.ts`, `collections.ts`, `query.ts` (no change beyond its callers), `present.ts`, `balance.ts`, `stats.ts`, `trash.ts` (only `assertCanTrash`'s callers and `restoreFromTrash`'s entry check), `worker/src/http/routes.ts` (preview route), `worker/src/mcp/server.ts` (`create_entry`: `assertRoleIn`)
- Modify: `worker/test/fixtures/users.ts` (`userCtx(who: UserRole | RoleTable, id, name, collections?, opts?: { canInvite?: boolean })`, and an exported `tableOf(who, collections?)`)
- Rename: `worker/test/scope.test.ts` → `worker/test/role-table.test.ts` (`git mv`), converted and extended
- Test: every test asserting `This key works only in` (grep) gets the new text

**Interfaces:**
- Consumes: Task 1 (`roleOf`, `topRole`, `roleRank`, `legacyTable`, `describeRoles`).
- Produces: `role-table.ts` exports; `CallerUser`/`createCtx` per Shared interfaces; in `access.ts`: `export function assertStaffIn(ctx: Ctx, collection: string): Role` (runs `assertRoleIn`, then refuses a non-staff role in that collection with `assertStaff`'s message and hint, the hint prefixed by `Your role in "<c>" is <role>. ` when the table has more than one entry; returns the role).

- [ ] **Step 1: Write the failing tests** in `worker/test/role-table.test.ts` (keep every converted scope test; the old `scope helpers` test becomes `role-table helpers`):

```ts
it("role-table helpers", () => {
  const t = userCtx({ "*": "reader", news: "editor", payroll: "visitor" }, "u_t", "t");
  expect([roleIn(t, "news"), roleIn(t, "column"), roleIn(t, "payroll")]).toEqual(["editor", "reader", "public"]);
  expect(readRoleIn(userCtx({ inquiries: "submitter" }, "u_s", "s"), "inquiries")).toBe("public");
  expect(collectionsAtLeast(userCtx({ "*": "editor", payroll: "reader", hr: "visitor" }, "u", "u"), "editor")).toEqual({ all: true, except: ["hr", "payroll"] });
  expect(collectionsAtLeast(userCtx({ "*": "editor", payroll: "reader", hr: "visitor" }, "u", "u"), "reader")).toEqual({ all: true, except: ["hr"] });
  expect(collectionsAtLeast(userCtx({ news: "editor", column: "contributor" }, "u", "u"), "editor")).toEqual({ all: false, only: ["news"] });
  expect(collectionsAtLeast(userCtx({ news: "editor", column: "contributor" }, "u", "u"), "contributor")).toEqual({ all: false, only: ["column", "news"] });
  const e = (() => { try { assertRoleIn(userCtx({ news: "editor" }, "u", "u"), "column"); } catch (x) { return x as FemtoError; } })()!;
  expect([e.code, e.message, e.hint]).toEqual(["forbidden", 'This key has no role in "column"', 'Your roles: editor in news. Ask a manager or admin to give you a role in "column".']);
  const s = (() => { try { assertStaffIn(t, "column"); } catch (x) { return x as FemtoError; } })()!;
  expect(s.message).toBe("This operation requires the contributor, editor, manager or admin role");
  expect(s.hint).toMatch(/^Your role in "column" is reader\. /);
});
it("a context without a user answers with its own role everywhere", () => {
  const admin = createCtx(env, ORIGIN, "admin"), pub = createCtx(env, ORIGIN, "public");
  expect([roleIn(admin, "news"), roleIn(pub, "news")]).toEqual(["admin", "public"]);
  expect(collectionsAtLeast(admin, "editor")).toEqual({ all: true, except: [] });
  expect(collectionsAtLeast(pub, "reader")).toEqual({ all: false, only: [] });
  expect(publicMediaRole(admin)).toBe("editor");
  expect(publicMediaRole(pub)).toBeNull();
});
describe("per collection", () => {
  // Seed as the owner: public collections news and column, private collection payroll (public: false), each with one
  // published and one draft entry; news has a reference field `related` to column.
  it('{ "*": reader, news: editor } publishes in news, reads but cannot write in column, reads private collections', ...);
    // createEntry(news, status published) succeeds; createEntry(column) -> forbidden with the assertStaffIn hint "Your role in \"column\" is reader. ...";
    // listEntries(column, status "all") returns only the published entry; listCollections names payroll.
  it('{ "*": editor, payroll: reader } reads payroll but cannot write there', ...);
    // getEntry(payroll, published id) ok; getEntry(payroll, draft id) -> not_found; updateEntry(payroll, …) -> forbidden.
  it('{ "*": editor, payroll: visitor } reads payroll as a visitor', ...);
    // getCollection(payroll) -> not_found (private, visitor); listCollections does not name payroll.
  it("expand into a reader collection and into a visitor collection shows what that role sees", ...);
    // getEntry(news, id, expand related) with { news: editor, "*": reader } equals the same call with userCtx("reader") for
    // the related field; with { news: editor } (column: visitor) it equals the keyless call's related field.
  it("stats and balance on a reader collection answer as for a reader", ...);
    // statsOf / getBalance on a ledger collection with { "*": reader, news: editor } equal the userCtx("reader") answers.
  it('a visitor entry applies to a collection created after the table, and "*" reaches new collections', ...);
    // ctx { "*": "reader", payroll: "visitor" } built before payroll exists; create payroll (private) and blog (private) as the
    // owner; getCollection(payroll) -> not_found, getCollection(blog) succeeds.
  it("revisions and preview need a staff role in the collection", ...);
    // { "*": reader, news: editor }: listRevisions(column, id) -> not_found; createPreviewUrl(column, id) -> forbidden; both work in news.
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/role-table.test.ts` — expected FAIL.
- [ ] **Step 3: Implement.**
  - `role-table.ts`: `roleIn` = `ctx.user ? roleOf(ctx.user.roles, c) : ctx.role`; `assertRoleIn` refuses when `roleIn` is `"public"` with the Refusals row 1 texts (`Your roles: ${describeRoles(ctx.user.roles)}.`); `collectionsAtLeast` per its type comment (no user: `roleRank(ctx.role) >= roleRank(min)` gives `{ all: true, except: [] }`, else `{ all: false, only: [] }`); `collectionsSql` gives `1`, `0`, `<column> IN (SELECT value FROM json_each(?))` or `<column> NOT IN (SELECT value FROM json_each(?))`; `publicMediaRole` = `ctx.user ? publicMediaRoleOf(ctx.user.roles) : canPublish(ctx.role) ? "editor" : null`.
  - Every `assertInScope(ctx, c); assertStaff(ctx);` pair (`entries.writeTarget`, `putSingle`, `restoreRevision`, `batchCollection`, `createPreviewUrl`, the preview route) becomes `assertStaffIn(ctx, c)`. `assertCanPublish`, `assertCanCreate`, `assertCanEdit`, `assertCanTrash` take `const role = assertStaffIn(ctx, c)` (for `assertCanCreate`: `assertRoleIn` first, then `if (roleIn(ctx, c) === "submitter")` the submitter branch, else `assertStaffIn`) and test `canPublish(role)` instead of `canPublish(ctx.role)`. `revisionsTarget`: `if (!isStaff(roleIn(ctx, c))) throw entryNotFound(…)` after `assertStaff`. Every `roleIn` read (`entries`, `present`, `balance`, `stats`, `collections.getCollection`) becomes `readRoleIn`. `listCollections`: visitors and submitters as today, else `collectionsSql(ctx, "reader", "name")`. `trash.restoreFromTrash` entry check: `assertRoleIn`. `ctx.role === "submitter"` checks elsewhere stay (a submitter table is never mixed, and `assertRoleIn` refused its other collections).
  - `createCtx`: `user` becomes `{ id, name, role, roles: user.roles ?? { "*": role }, canInvite: user.canInvite ?? false }`. `key-auth.callerFromKeyRow`: `roles = legacyTable(r.role, collections)`, `role = topRole(roles)` (Task 4 replaces the source).
  - Fixture: `tableOf(who, collections)` = a string gives `legacyTable(who, collections ?? null)`, an object is itself; `userCtx` builds `createCtx(env, ORIGIN, topRole(table), { id, name, roles: table, canInvite })`.
- [ ] **Step 4: Run** `npx vitest run worker/test/role-table.test.ts worker/test/entries.test.ts worker/test/batch.test.ts worker/test/preview.test.ts worker/test/revisions.test.ts worker/test/collections.test.ts worker/test/present.test.ts worker/test/balance.test.ts worker/test/stats.test.ts worker/test/submitter.test.ts worker/test/ledger-*.test.ts worker/test/mcp-snapshots.test.ts` and `npm run typecheck` — expected PASS, snapshots unchanged.
- [ ] **Step 5: Commit** `refactor: role-table hub; entry and collection checks ask the role in that collection`.

---

### Task 3: Media, trash and the staff log view on the role in that collection

**Model:** top-tier (media rights are subtle).
**Spec:** How access asks (rows `access.ts` media, `media-access.ts`, `media-usage.ts`, `media-delete.ts`, `media-upload.ts`…, `trash.ts`, `activity.ts` staff view); call 4, 5, 8; Activity log (staff view).

**Files:**
- Modify: `worker/src/core/access.ts` (`canChangeAnyMedia` = `publicMediaRole(ctx) === "editor"`; `canChangeMediaOf(ctx, c)` = `c === null ? publicMediaRole(ctx) === "editor" : canPublish(roleIn(ctx, c))`; `limitedMediaWho`; `assertCanCopyPublic`; `assertCanChangeMedia`), `media-access.ts` (`mediaOpenSql` gains `min?: "reader" | "editor"`, default reader, using `collectionsSql`), `media-usage.ts` (prune: `mediaOpenSql(ctx, { alias: "m", min: "editor" })`), `media-delete.ts` (`askEditor`, `limitedMedia` on `canPublish(topRole)`, `namedUses` on `readRoleIn(ctx, name) !== "public"`), `media-upload.ts`, `media-forms.ts` (`for=`: `roleIn` must be staff or submitter, else the `assertStaffIn` refusal; `private=`: `assertStaffIn`), `media-sessions.ts` (`assertStaffIn` for a new private upload), `trash.ts` (`listTrash`, `trash.ts:248` uses `readRoleIn`), `activity.ts` (staff branch only)
- Modify: `worker/src/core/scope.ts` (delete `inScope` and `assertInScope`; only `scopeOf` stays, for MCP until Task 9)
- Test: `worker/test/role-table.test.ts` (new describe), and the existing media, trash and activity tests whose texts change (grep `without a scope`, `limited to some collections`)

**Interfaces:**
- Consumes: Task 2 (`roleIn`, `readRoleIn`, `assertStaffIn`, `collectionsAtLeast`, `collectionsSql`, `publicMediaRole`).
- Produces: `mediaOpenSql(ctx: Ctx, opts?: { alias?: string; preview?: { collection: string; ids: string[] }; min?: "reader" | "editor" }): OpenSql`.

Text changes (exact): every "without a scope" in media texts becomes `with "*": editor`; `An editor limited to some collections` becomes `An editor in some collections`; the prune refusal for a caller whose strongest role publishes but whose public media role is not editor is message `Pruning media requires "*": editor, or the manager or admin role (media is shared across collections)`, hint `<limitedMediaWho> moves only media it uploaded that no entry uses (delete media with its ids). Ask a user with "*": editor, a manager or an admin to prune.`

- [ ] **Step 1: Write the failing tests** in `worker/test/role-table.test.ts`, `describe("per collection: media, trash, log")` (seed as the owner: collections news, column, payroll (private files allowed), a public image, an unused public file older than an hour, unused files private to news and to payroll older than an hour, trashed entries in news and column, a trashed collection `blog`, a trashed collection `old-payroll` named in the table as reader):
  - `'{ "*": reader, news: editor } lists media, cannot prune, has contributor rights on public media and editor rights on news files'`: `listMedia` succeeds; `pruneMedia` → forbidden with the new message; `updateMedia(public image, alt)` → forbidden; `updateMedia(file private to news, alt)` succeeds; `updateMedia(file private to column, alt)` → forbidden (it can open it: `getMedia` succeeds).
  - `'{ "*": editor, payroll: reader } has editor rights on public media, and prune leaves payroll files alone'`: `updateMedia(public image, alt)` succeeds; `pruneMedia({ apply: true })` moves the unused public file and the unused news file, and `getMedia(payroll file)` is still live.
  - `'the trash lists entries where the user is contributor or above, and collections only through "*"'`: `{ news: editor, column: contributor }` lists both entries and no collection; `{ "*": editor, "old-payroll": reader }` lists `blog` and not `old-payroll`; `{ "*": reader, news: editor }` lists the news entry only.
  - `'the log shows rows of collections where the user is contributor or editor, plus public media'`: `{ "*": reader, news: editor }` gets news entry rows and public-media rows, no column rows; `{ "*": editor, payroll: reader }` gets column rows and no payroll rows; both have `keyId` and `connection` null.
- [ ] **Step 2: Run** `npx vitest run worker/test/role-table.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** the files above. `listTrash`: entries filtered by `collectionsSql(ctx, "contributor", "c.name")`; collections only when `collectionsAtLeast(ctx, "contributor").all`, minus its `except` names. Activity staff branch: `const set = collectionsAtLeast(ctx, "contributor")`; with `all`, the walk adds `(a.collection IS NULL OR (a.collection <> '' AND a.collection NOT IN (SELECT value FROM json_each(?))))` (no bind when `except` is empty: today's term); with `only`, today's union, one branch per name of `only` (empty `only`: no entry branches, only the public-media branch).
- [ ] **Step 4: Run** `npx vitest run worker/test/role-table.test.ts worker/test/media*.test.ts worker/test/trash.test.ts worker/test/activity*.test.ts worker/test/rows-read.test.ts`, `grep -rn "assertInScope\|inScope(\|scopeOf" worker/src` (expected: only `core/scope.ts` and `mcp/`), and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `refactor: media rights, prune, trash and the staff log view by the role in each collection`.

---

### Task 4: Database version 19 — the role table in storage and in every input

**Model:** top-tier (migration, guarded writes, import).
**Spec:** Storage and migration; Who manages whom (admin and manager; not delegates); Surfaces > User object, HTTP (first two bullets), MCP (`invite_user`/`update_user` `roles`; `list_users`); Export and import; Activity log (`user.add`/`user.update` details, manager reach); Independent invitees (Export and import bullet); Test plan > Migration, Export and import, Reads per request.

`canInvite` and `invitedBy` exist in storage from here, always `false`/`null` until Task 5; their inputs come in Tasks 5 and 7. `cli/test` is not run in this task except the two files named below; Task 10 converts the CLI commands (their tests use a fake server).

**Files:**
- Create: `worker/migrations/0017_v19.sql` (the spec's SQL, with 0010's `PRAGMA defer_foreign_keys = on/off` and its comments adapted; `UPDATE settings SET value = '19'`)
- Modify: `worker/src/core/schema.ts` (`SCHEMA_VERSION = 19`, comment), `worker/src/core/key-format.ts` (`bootstrapSql` inserts `roles` `{"*":"admin"}`; `noSuchUserHint` names `--roles`)
- Modify: `worker/src/core/key-auth.ts` (`u.roles, u.can_invite`; `roles = JSON.parse`, `canInvite = can_invite === 1`; `findActiveKey().user.role` = `topRole`)
- Modify: `worker/src/core/users.ts` (Interfaces below; delete `checkedRole`, `checkedCollections`, `assertScopeFitsRole`, `scopeJson`, `SCOPE_MAX`), `worker/src/core/roles.ts` (delete `SCOPED_ROLES`, `MANAGER_ROLES`; keep `canManageRole` until Task 10)
- Modify: `worker/src/core/keys.ts` (`u.role AS user_role` → `u.roles AS user_roles, u.invited_by AS user_invited_by`, so every `assertInReach` call gets `{ id, name, roles, invitedBy }` from the key row; `keyLimitsProblem(user: { id: string; roles?: RoleTable })`; `assertInvitable(name: string, roles: RoleTable)` replaces `assertInvitableRole`; insert guard `(${submitterSql("users")}) = ?`; child-key guard `${staffSql("u")}`; every `inReachSql` → `reachSql`)
- Modify: `worker/src/core/invitations.ts` (`roles` input; default and restore rule from the spec's Delegated invites bullet "`invite_user` without `roles`"; conflict `User "<name>" already has other roles`, hint `Re-inviting never changes roles: change them with update_user (CLI: femtocms users update <name> --roles <table>).`; `TICKET_SELECT u.roles`)
- Modify: `worker/src/core/handover.ts` (`HandoverInput.roles: RoleTable` replaces `role`; first line `as <name> (<describeRoles>)`; `ROLE_LINE[topRole(roles)]`), `cli/src/commands/keys.ts` (`--invite` reads `roles` from `GET /api/users`, refuses by `topRole`, passes `roles`)
- Modify: `worker/src/core/transfer.ts` (`ExportUser`, plan, import rules, `writeImport`)
- Modify: `worker/src/core/activity.ts` (manager branch uses `reachSql`)
- Modify: `worker/src/http/routes.ts` (`POST`/`PATCH /users` accept `["name", "roles"]`, hint `ROLES_MOVED_HINT` when the body has `role` or `collections`; `PATCH` answers `updateUser`'s object), `worker/src/mcp/server.ts` (`invite_user` and `update_user`: `roles` replaces `role` and `collections`, schema `z.record(z.string(), z.enum(["admin", "manager", "editor", "contributor", "reader", "visitor"]))`; `list_users` description names `roles`, `canInvite`, `invitedBy`; `update_user` returns `updateUser`'s object as it is, no longer wrapped in `{ user }`)
- Modify: `worker/test/fixtures/users.ts` (`seedUser(id, name, who: UserRole | RoleTable, opts?: { collections?: string[]; canInvite?: boolean; invitedBy?: string })` writes `rolesJson(tableOf(…))`; `userKey(who, name, id?, opts?)` likewise), `worker/test/fixtures/private.ts`, `worker/test/fixtures/ledger.ts`, `worker/test/fixtures/caller.ts` (comment)
- Test: `worker/test/migrations.test.ts`, `users.test.ts`, `keys.test.ts`, `invite.test.ts`, `invitations.test.ts`, `transfer.test.ts`, `http.test.ts`, `strict-bodies.test.ts`, `mcp.test.ts`, `mcp-tool-list.test.ts` (its `UPDATE users SET role` lines become `roles`), `round-trips.test.ts`, `activity-people.test.ts`, `child-key-cap.test.ts`, `oauth.test.ts`, `own-keys.test.ts`, `message-http.test.ts`, `plan.test.ts`, `submitter*.test.ts`, `entries.test.ts`, `media-upload.test.ts`, `key-where-manage.test.ts`; `cli/test/local-runner.test.ts` (migration list, `Applied migration 0017_v19.sql`), `cli/test/deploy.test.ts` (its `INSERT INTO users`), `cli/test/handover.test.ts`; snapshots of the people tools (`-u`, diff limited to `list_users`, `invite_user`, `update_user`)

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces (in `users.ts`):
  - `export interface UserInfo { id: string; name: string; roles: RoleTable; canInvite: boolean; invitedBy: string | null; createdAt: string; removedAt: string | null }`
  - `export function addUser(ctx: Ctx, input: { name: unknown; roles: unknown }): Promise<{ user: UserInfo; restored: boolean }>`
  - `export function updateUser(ctx: Ctx, ref: string, input: { name?: unknown; roles?: unknown }): Promise<{ user: UserInfo; widerInvitees?: string[] }>`
  - `export function reachSql(ctx: Ctx, alias?: string): { sql: string; binds: unknown[] }` (`""` and `[]` for an admin's root key; the manager reach of the spec for a manager and an admin's child key; Task 5 adds the delegate)
  - `export function assertInReach(ctx: Ctx, target: { id: string; name: string; roles: RoleTable; invitedBy: string | null }): void`
  - `export function assertGrantable(ctx: Ctx, table: RoleTable): void`
  - `export const submitterSql = (a: string) => string; export const staffSql = (a: string) => string;`
  - `export function getMe(ctx: Ctx): { id: string; name: string; roles: RoleTable; canInvite: boolean; role: UserRole }`
- Produces (in `transfer.ts`): `export interface ExportUser { id: string; name: string; roles: RoleTable; canInvite: boolean; invitedBy: string | null; createdAt: string; removedAt: string | null }`.

Rules to carry over exactly (today's texts where the case maps): a manager (or an admin's child key) acts only within `inManagerReach` and gives only tables that pass it; `assertInReach` says `A manager cannot change an admin` for an admin table or the owner, `A manager cannot change a submitter` for a submitter table, `A manager cannot change a reader` for any other table out of reach; `assertGrantable` says `A manager cannot give the admin role` / `the submitter role` / `the reader role` (a table of readers only), hint `A manager gives the manager role, or tables with at least one contributor or editor entry and otherwise reader or visitor entries. Ask the site's administrator for anything else.`; the child-key texts stay. The owner's table stays `{"*":"admin"}` (`The owner's role cannot change`). A table changes to or from a submitter table only while the user has no active key (`keysFirst`, text `…so the roles cannot change to or from submitter`). `users add` and `POST /api/users` always need `roles`; restoring writes the given table. The removed-user hint is `To restore them, run users add <name> --roles <table>.`; the active-user conflict hint is `To change their roles, run users update <name> --roles <table>. Names are unique in any case.`. Log details: `user.add` `{ roles }` (plus `restored: true`), `user.update` only what changed of `roles: {from, to}` and `name: {from, to}`.

- [ ] **Step 1: Write the failing tests.**
  - `migrations.test.ts`: `it("schema 18 → 19 maps every user to its role table, keeps rowids, keys and the users list order")` — on a v18 database seed the owner (with `KEY`), an unscoped manager, an editor with `collections '["news","events"]'`, a submitter `'["inquiries"]'` with a key that has limits, an unscoped reader, a removed contributor `'["news"]'`; record rowids and `SELECT id FROM users ORDER BY created_at DESC, rowid DESC`; apply all migrations; expect `schemaVersion()` `"19"`, columns `["id","name","roles","can_invite","invited_by","created_at","removed_at"]`, roles texts `{"*":"admin"}`, `{"*":"manager"}`, `{"events":"editor","news":"editor"}`, `{"inquiries":"submitter"}`, `{"*":"reader"}`, `{"news":"contributor"}`, every `can_invite` 0 and `invited_by` null, the same rowids and order, no foreign key violations, `tableSql("keys")` contains `REFERENCES users(id)`, `pragma_index_info('users_invited_by')` is `[{ name: "invited_by" }]`, inserts with roles `'[]'` and `'x'` fail with `/CHECK/`, and `resolveCaller(env, "Bearer " + KEY)` is `{ role: "admin", user: { id: "u_owner", name: "owner" } }`. `it("a failing 0017_v19.sql leaves the old users table")` as the 0007 one. The first test's list and version `19`; `schemaState` test: 19 current, 3 to 18 upgradable. `peopleRows` normalizes a users row to `{ rowid, id, name, created_at, removed_at, roles }` (a row with `role` maps through `legacyTable`), and the tests that `UPDATE users SET role` write `roles`.
  - `users.test.ts` (convert every `role`/`collections` input to `roles`; then add): `it("roles replaces the whole table, and the answer and log show it")` (`updateUser` with `{ roles: { news: "editor" } }` on `{ "*": "editor" }` answers `roles: { news: "editor" }`, the row's text is `{"news":"editor"}`, the log detail is `{ roles: { from: { "*": "editor" }, to: { news: "editor" } } }`); `it("a manager reaches tables with a contributor or editor entry and gives only those")` (`{ "*": "reader", news: "editor" }` changeable; `{ "*": "reader" }` → `A manager cannot change a reader`; giving `{ "*": "reader" }` → `A manager cannot give the reader role`; giving `{ "*": "admin" }` → `A manager cannot give the admin role`); `it("the owner's table cannot change")` (`{ "*": "manager" }` → conflict `The owner's role cannot change`; `{ "*": "admin" }` succeeds and logs nothing); `it("a submitter's collections change with active keys; a change to or from submitter is refused while it has keys")`; `it("invalid tables are validation_failed on roles.<key>")` (one HTTP case per shape family); `it("GET /api/me answers roles, canInvite and the strongest role")`.
  - `http.test.ts` / `strict-bodies.test.ts`: `it("role and collections in a user body are refused with the 0.36.0 hint")` — `POST /api/users {"name":"a","role":"editor"}` and `PATCH /api/users/a {"collections":["news"]}` → 422, issue path `role` / `collections`, `hint` equals `ROLES_MOVED_HINT`.
  - `invitations.test.ts` / `invite.test.ts`: convert; add `it("invite_user restores a removed user with their stored table when roles is left out")` and `it("re-inviting with other roles is a conflict")`; the note's first line reads `as hanako (editor in news)` for `{ news: "editor" }`.
  - `transfer.test.ts`: `it("a round trip keeps roles, canInvite and invitedBy")`; `it("a 0.35.0 file (role and collections) imports mapped as the migration maps it")` (`{ role: "editor", collections: ["news","events"] }` → stored `{"events":"editor","news":"editor"}`; `{ role: "manager" }` → `{"*":"manager"}`); `it("import stores a table given in reverse key order canonically, and the user can then be updated")` (file roles `{ news: "editor", "*": "reader" }` → stored `{"*":"reader","news":"editor"}`, then `updateUser` with `{ name: "x2" }` succeeds); `it("import refuses both shapes in one user, an invitedBy outside the file or pointing at itself, and invitedBy with canInvite")` (paths `users[0].role`, `users[1].invitedBy`, `users[2].invitedBy`, `users[3].canInvite`); `it("import refuses canInvite on a manager, an admin, a submitter and a readers-only table")`; the owner is imported as `{"*":"admin"}`, `canInvite: false`, `invitedBy: null` whatever the file says.
  - `round-trips.test.ts`: `it("a key with a role table authenticates in the same round trips")` — `GET /api/products/<id>` with a key of `{ "*": "reader", products: "editor" }` makes 2.
- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts worker/test/users.test.ts worker/test/transfer.test.ts worker/test/http.test.ts` — expected FAIL.
- [ ] **Step 3: Implement.** `UserRow.roles` keeps the text read; every `UPDATE` guards `AND roles = ?` with it (replacing `AND role = ?` and the `collections IS [NOT] NULL` guards, which the table makes needless). Writes bind `rolesJson(table)`. `inManagerReach` in SQL is the spec's `reachSql` text. `transfer.ts` import: per user, exactly one of `roles` or `role` (both: issue on `users[i].role`, `give roles, or role and collections from a file made before 0.36.0, not both`; `collections` beside `roles`: issue on `users[i].collections`); `role` maps through `legacyTable` (with the old `checkedCollections` rules inlined as issues: list of 1 to 100 names, a submitter needs them, a manager or admin has none); `roles` through `checkedRoles` (issues re-pathed to `users[i].roles.<key>`); `canInvite` absent or boolean, refused by `canInviteProblem` (issue `users[i].canInvite`); `invitedBy` null/absent or another file user's id (checked after the loop), and never with `canInvite: true`; the submitter key rule on `topRole(table) === "submitter"`; `PlannedUser.roles` is `rolesJson(table)`; `writeImport` inserts and upserts `roles, can_invite, invited_by`. `deploy` needs no change (it moves users through export and import).
- [ ] **Step 4: Run** the test files listed under Files, `npx vitest run worker/test/mcp-snapshots.test.ts -u` (check the diff touches only the people tools), `npm run build:worker`, `npx vitest run cli/test/local-runner.test.ts cli/test/deploy.test.ts cli/test/handover.test.ts`, and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: database version 19 — one role table per user in storage, HTTP, MCP and export`.

---

### Task 5: canInvite, and the people a delegate manages

**Model:** top-tier (reach and guards).
**Spec:** Delegated invites (first three bullets and Details); Who manages whom (delegate reach and guard); Surfaces > HTTP (`requirePeopleCaller`); Refusals rows 3–6; calls 9, 10, 12.

**Files:**
- Modify: `worker/src/core/access.ts` (`isDelegate`, `requirePeopleCaller`)
- Modify: `worker/src/core/users.ts` (`canInvite` input; delegate branches in `reachSql`, `assertInReach`, `assertGrantable`, `listUsers`, `addUser`, `updateUser`, `removeUser`; `invited_by` on users a delegate adds)
- Modify: `worker/src/http/routes.ts` (`requireManager` → `requirePeopleCaller` on `POST /users`, `PATCH /users/:user`, `POST /users/:user/keys`; user bodies accept `canInvite`)
- Test: `worker/test/delegation.test.ts` (new)

**Interfaces:**
- Consumes: Task 4 (`UserInfo`, `reachSql`, `assertInReach`, `assertGrantable`); Task 1 (`widerKeys`, `canInviteProblem`, `rolesJson`).
- Produces:
  - `access.ts`: `export function isDelegate(ctx: Ctx): boolean` (a user caller with `canInvite`, not a manager or admin); `export function requirePeopleCaller(ctx: Ctx): void` (manager, admin or delegate; public `unauthorized`; others `forbidden` `This operation requires the manager or admin role`, hint `Ask a manager or admin to do this, or to give you the invite permission.`).
  - `users.ts`: `addUser(ctx, input: { name: unknown; roles: unknown; canInvite?: unknown })`, `updateUser(ctx, ref, input: { name?: unknown; roles?: unknown; canInvite?: unknown })`.

Rules: `canInvite` is a boolean (`assertOptionalBoolean`). Giving or taking it as a delegate: `Only a manager or admin gives the invite permission`. On the next state, `canInvite: true` with `canInviteProblem(roles)` is `validation_failed` on `canInvite` (that message, hint `Give canInvite to a user who works as a contributor or editor in some collection, or pass canInvite: false with the change (--no-can-invite).`); with `invitedBy` set it is `forbidden` `"<name>" was invited by <delegate name>, so they cannot invite others` (hint per the Refusals table). A delegate: acts only on `invitedBy === ctx.user.id` (`You manage only the users you invited`, hint `Ask a manager or admin to change "<name>".`); gives only tables with values in reader, contributor, editor and visitor with at least one contributor or editor (`You can give only reader, contributor and editor, with at least one contributor or editor`, hint `Ask a manager or admin for anything else.`) and with `widerKeys(table, ctx.user.roles)` empty (`A user you invite gets no more than you have`, hint `Wider than yours in: <key> (<invitee>; you are <delegate>), … Give a lower role there, or ask a manager or admin.`, `public` printed as `visitor`). A delegate's `reachSql` is ` AND <a>invited_by = ? AND EXISTS (SELECT 1 FROM users d WHERE d.id = ? AND d.can_invite = 1 AND d.removed_at IS NULL AND d.roles = ?)` with binds `[id, id, rolesJson(ctx.user.roles)]`; a new user's `INSERT … SELECT … WHERE EXISTS (<the same delegate check>)`, and 0 changes there is `changedMeanwhile(ctx.user)`. `updateUser` also guards `AND can_invite = ?` (the value read). Log details add `canInvite` (`user.add`: present only when true; `user.update`: `{from, to}` when it changed).

- [ ] **Step 1: Write the failing tests** in `worker/test/delegation.test.ts` (seed the owner; `mia` manager; delegate `dee` `{ news: "editor", column: "contributor" }` with `canInvite`; plain editor `ed`; keys for each; collections news, column, payroll):
  - `it("a manager gives and takes canInvite; a manager's and an admin's child key may too")`
  - `it("canInvite is refused on the owner, a manager, an admin, a submitter and a readers-only table")` (each 422 path `canInvite`)
  - `it("a table change that makes a delegate a manager must clear canInvite in the same request")` (`{ roles: { "*": "manager" } }` → 422 `canInvite`; with `canInvite: false` → 200)
  - `it("a delegate adds a user within the bound; invitedBy is the delegate")` (`{ news: "editor" }`, `{ news: "contributor", column: "contributor" }`, `{ news: "editor", column: "reader" }` succeed; answer `invitedBy: "u_dee"`; log `user.add` row `user` is `dee`)
  - `it("a delegate is refused wider tables, other kinds, canInvite and non-invitees")` — `{ news: "editor", column: "editor" }` → `A user you invite gets no more than you have` with hint `Wider than yours in: column (editor; you are contributor). …`; `{ "*": "reader", news: "editor" }` → hint names `* (reader; you are visitor)`; `{ "*": "manager" }`, `{ inquiries: "submitter" }`, `{ news: "reader" }` → `You can give only reader, contributor and editor, with at least one contributor or editor`; `canInvite: true` → `Only a manager or admin gives the invite permission`; `PATCH /api/users/ed` → `You manage only the users you invited`
  - `it("an invitee cannot get canInvite")` (as a manager: `"<name>" was invited by dee, so they cannot invite others`)
  - `it("a delegate lists only their invitees, removed ones too")`
  - `it("a delegate changes, removes and restores only their invitees")`
  - `it("when a delegate is removed or loses canInvite, a manager manages the invitees and the delegate no longer does")`
  - `it("a delegate's write is refused when the delegate was narrowed between auth and write")` (use `worker/test/fixtures/held-db.ts` as other concurrency tests do: change `dee`'s roles after authentication and before the batch; the answer is `conflict` and no row changed)
  - `it("a delegate whose own table was stored by import invites")` (export, wipe, import a file whose `dee` roles are in reverse key order; `dee` adds `{ news: "editor" }`)
  - `it("POST /api/users from a plain editor is 403 before the body is read")`
- [ ] **Step 2: Run** `npx vitest run worker/test/delegation.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** the rules above in the order the spec gives ("the role given, then the target in reach, then the write, which repeats the guards in its `WHERE`").
- [ ] **Step 4: Run** `npx vitest run worker/test/delegation.test.ts worker/test/users.test.ts worker/test/http.test.ts worker/test/strict-bodies.test.ts worker/test/child-key-cap.test.ts` and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: canInvite; a delegate adds, changes and removes only their own invitees, never wider than themselves`.

---

### Task 6: A delegate's invitations and keys

**Model:** top-tier.
**Spec:** Delegated invites (Details: invitations only, wider re-invite, child key, `GET /api/keys`); call 13; Refusals rows 8 and 9; Surfaces > MCP (`invite_user` `roles` required from a delegate).

**Files:**
- Modify: `worker/src/core/keys.ts` (`createKey`, `listKeys`, `revokeKey`), `worker/src/core/invitations.ts` (`inviteUser`)
- Test: `worker/test/delegation.test.ts`

**Interfaces:**
- Consumes: Task 5 (`requirePeopleCaller`, `isDelegate`, delegate `reachSql`/`assertInReach`/`assertGrantable`).
- Produces: no new exports.

Rules: `createKey` runs `requirePeopleCaller`; a delegate without `invitation: true` gets `You can make only invitations` (hint `femtocms keys create <user> --invite (MCP invite_user).`) before anything else; a delegate's invitation for an invitee with `widerKeys(invitee.roles, ctx.user.roles)` not empty gets `"<name>" now has more than you have, so you cannot invite them again` (hint `Narrow their roles first (users update), or ask a manager or admin.`); the insert guard appends `reachSql`. `inviteUser` runs `requirePeopleCaller`; from a delegate a new user needs `roles` (refusal `validation_failed` on `roles`, message `roles is required: give the new user's roles, within yours (<describeRoles of the delegate>)`); it re-checks the wider rule for an active invitee before `createKey`. `listKeys`: a delegate (root key) with no user lists `k.user_id = ? OR u.invited_by = ?`; with a user, their own or an invitee's (`You manage only the users you invited` otherwise). `revokeKey`: a delegate's root key revokes their own keys and their invitees' keys (guard `AND user_id IN (SELECT id FROM users WHERE 1 = 1<reachSql>)`); a child key gets `A child key cannot manage keys`.

- [ ] **Step 1: Write the failing tests** in `worker/test/delegation.test.ts`, `describe("a delegate's invitations and keys")`:
  - `it("a delegate invites within the bound with expiry, limits, where and replace")` (`inviteUser` as `dee` for a new `hana` with `{ news: "editor" }`, `expiresAt`, `limits: ["5/minute"]`, a `where` rule, then again with `replace: true`; the key rows carry them)
  - `it("a delegate makes only invitations")` (`POST /api/users/hana/keys` without `invitation` → 403 `You can make only invitations`)
  - `it("a delegate must give roles for a new user")`
  - `it("a delegate's child key may invite but cannot list or revoke keys")` (`appKey`-style child of `dee`: `inviteUser` succeeds; `revokeKey` → `A child key cannot manage keys`)
  - `it("a delegate's root key lists and revokes an invitee's key, and lists own and invitee keys together")`
  - `it("after a delegate is narrowed, they may still remove the invitee and revoke their keys, but not invite them again")` (narrow `dee` as `mia` to `{ news: "contributor" }`; `hana` is `{ news: "editor" }`; re-invite → the wider refusal; `revokeKey` and `removeUser` succeed)
- [ ] **Step 2: Run** `npx vitest run worker/test/delegation.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** the rules above.
- [ ] **Step 4: Run** `npx vitest run worker/test/delegation.test.ts worker/test/keys.test.ts worker/test/invitations.test.ts worker/test/invite.test.ts worker/test/own-keys.test.ts worker/test/key-where-manage.test.ts` and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: delegates make invitations only, and list and revoke their invitees' keys`.

---

### Task 7: Narrowing a delegate, and independent invitees

**Model:** top-tier.
**Spec:** call 11; Surfaces > HTTP (`widerInvitees`); Independent invitees (all of it); Activity log (`user.update` `widerInvitees`, `invitedBy`).

**Files:**
- Modify: `worker/src/core/users.ts` (`updateUser`: `widerInvitees`, `invitedBy`), `worker/src/http/routes.ts` (`PATCH /users/:user` accepts `invitedBy`; answers `{ user, widerInvitees? }`)
- Test: `worker/test/delegation.test.ts`

**Interfaces:**
- Consumes: Task 5.
- Produces: `updateUser(ctx, ref, input: { name?: unknown; roles?: unknown; canInvite?: unknown; invitedBy?: unknown }): Promise<{ user: UserInfo; widerInvitees?: string[] }>` (`widerInvitees` names sorted, present only when not empty).

Rules: when `roles` changes on a user who has active invitees, one query reads them (`SELECT name, roles FROM users WHERE invited_by = ? AND removed_at IS NULL`) and `widerInvitees` lists those with `widerKeys(invitee, newRoles)` not empty; it goes into the answer and the `user.update` detail. `invitedBy`: only `null` (else `validation_failed` on `invitedBy`, message `invitedBy can only be cleared (null)`, hint `A user's invitedBy is set only when a delegate invites them.`); only an admin's root key (`Only an admin makes an invitee independent`, hint `Ask an admin.`; an admin's child key `A child key cannot make an invitee independent`, hint per the spec); on a user without `invitedBy` it changes and logs nothing; the write guards `AND invited_by IS ?` (the value read) and sets `invited_by = NULL`; detail `invitedBy: { from: "<id>", to: null }`; the `canInvite` check reads the next `invitedBy`.

- [ ] **Step 1: Write the failing tests** in `worker/test/delegation.test.ts`, `describe("narrowing and independence")`:
  - `it("narrowing a delegate names the wider invitees in the answer and the log, and changes no invitee")` (`PATCH /api/users/dee {"roles":{"news":"contributor"}}` → `widerInvitees: ["hana"]`; `hana`'s row unchanged; the `user.update` detail has `widerInvitees: ["hana"]`; a narrowing that leaves none wider has no `widerInvitees` key)
  - `it("an admin makes an invitee independent, alone or with canInvite")` (`{ invitedBy: null }` → `invitedBy: null`, detail `{ invitedBy: { from: "u_dee", to: null } }`; then a second invitee with `{ invitedBy: null, canInvite: true }` → both set)
  - `it("only an admin's root key makes an invitee independent")` (manager, `dee`, and an admin child key refused with the spec texts)
  - `it("invitedBy takes only null")` (`"u_mia"` → 422 path `invitedBy`)
  - `it("invitedBy null on a user without one changes and logs nothing")` (on the owner and on `ed`)
  - `it("after independence the former delegate cannot list, change, remove, invite or revoke for the user")`
  - `it("a delegate write racing independence is refused")` (held-db: clear `invited_by` between `dee`'s auth and write)
- [ ] **Step 2: Run** `npx vitest run worker/test/delegation.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** the rules above.
- [ ] **Step 4: Run** `npx vitest run worker/test/delegation.test.ts worker/test/users.test.ts worker/test/strict-bodies.test.ts` and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: narrowing a delegate names the invitees now wider; an admin may make an invitee independent`.

---

### Task 8: What a delegate reads in the activity log

**Model:** mid-tier OK.
**Spec:** Activity log ("What a delegate reads", decided).

**Files:**
- Modify: `worker/src/core/activity.ts` (one more branch / `OR`)
- Test: `worker/test/activity-people.test.ts`

**Interfaces:**
- Consumes: Task 5 (`isDelegate`); Task 3 (the staff branch).
- Produces: none.

Rule: for `isDelegate(ctx)`, rows with `a.target_type = 'user' AND a.target_id IN (SELECT id FROM users WHERE invited_by = ?)` or `a.target_type = 'key' AND a.target_id IN (SELECT k.id FROM keys k JOIN users u ON u.id = k.user_id WHERE u.invited_by = ?)` are added: with a walk, as an `OR` beside the `+a.target_type IN ('entry', 'collection', 'media')` term; with a union, as one more branch with the same `LIMIT`. `keyId` and `connection` stay `NULL` (the staff view). Without `canInvite` the branch is absent.

- [ ] **Step 1: Write the failing tests** in `worker/test/activity-people.test.ts`, `describe("a delegate's log")`:
  - `it("a delegate sees their invitees' user and key rows, a key.reuse row included, without keyId or connection")` (invite `hana`, exchange the ticket, exchange it again for a `key.reuse` row; `dee`'s `listActivity({ action: "key." })` holds `key.create`, `key.redeem`, `key.reuse` for `hana`'s key, each `keyId: null`)
  - `it("a delegate sees no rows of users they did not invite, and none once canInvite is taken")`
  - `it("a delegate without '*' (union) and with '*' (walk) both get the invitee rows")` (`dee` `{ news: "editor" }` and a second delegate `{ "*": "contributor" }`)
- [ ] **Step 2: Run** `npx vitest run worker/test/activity-people.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** the rule.
- [ ] **Step 4: Run** `npx vitest run worker/test/activity*.test.ts worker/test/rows-read.test.ts` — expected PASS.
- [ ] **Step 5: Commit** `feat: a delegate reads their invitees' user and key rows in the activity log`.

---

### Task 9: MCP — rights, tool list cache, instructions and people tools

**Model:** top-tier (cache key safety; reviewers read snapshot diffs).
**Spec:** Surfaces > MCP (all bullets); call 7; Test plan > Surfaces (MCP lines).

**Files:**
- Modify: `worker/src/mcp/instructions.ts` (`McpRights`, `mcpRights(ctx)`, instructions), `worker/src/mcp/server.ts` (cache key, people tools, `strictInputs` hint), delete `worker/src/core/scope.ts`'s last export and the file
- Test: `worker/test/mcp-snapshots.test.ts` (new sessions), `worker/test/mcp-tool-list.test.ts`, `worker/test/mcp.test.ts`, snapshots under `worker/test/__snapshots__/`

**Interfaces:**
- Consumes: Tasks 1–8.
- Produces:
  - `export interface McpRights { top: UserRole; publish: boolean; anyMedia: boolean; people: "all" | "invitees" | null; emptyTrash: boolean; admin: boolean }`
  - `export function mcpRights(ctx: Ctx): McpRights` (`publish` = `canPublish(top)`; `anyMedia` = `publicMediaRole(ctx) === "editor"`; `people` = `"all"` for a manager or admin, `"invitees"` for `isDelegate`, else null; `emptyTrash` = manager or admin; `admin` = `top === "admin"`)
  - Cache key `JSON.stringify([rights, capsOf(ctx.env)])`.

Texts: tool descriptions depend only on `rights` and caps. `invite_user` from a delegate: `roles` required (its description says so), no default; from a manager or admin `roles` defaults to `{ "*": "editor" }` for a new user. `update_user` gains `canInvite` (boolean) and `invitedBy` (`z.null()`), and its description says `invitedBy: null makes an invitee independent (an admin's own key only)`. For `people: "invitees"`, the four people tools say `the users you invited` in place of `every user` and name the bound (`at or below your own role in each collection`). Instructions: the header keeps `(<top>)`; for a table other than `{ "*": role }` a line `Your roles: <describeRoles>.`; the first can-line becomes `- read every entry of the collections where you have a role, drafts and entries waiting for review included where you are a contributor or editor; any other collection looks to you as it does to a visitor` when the table is not `{ "*": role }`; workflow step 1 says `list_collections holds what you may read`; a delegate gets `- invite people into the collections you work in, at or below your own role there, and change or remove only the people you invited (invite_user, update_user, remove_user; list_users shows them)`; the media lines follow `anyMedia` with the Task 3 wording (`SCOPED_MEDIA_NOTE` and `CANNOT_MEDIA_SCOPED` say `with "*": editor`). `strictInputs` passes `{ error: (iss) => iss.code === "unrecognized_keys" && iss.keys.some((k) => k === "role" || k === "collections") ? ROLES_MOVED_HINT : undefined }` to `z.strictObject`.

- [ ] **Step 1: Write the failing tests.**
  - `mcp-snapshots.test.ts`: `it("editor in one collection, reader elsewhere")` pins session `editor-table` (`{ "*": "reader", news: "editor" }`); `it("delegate")` pins `delegate` (`{ news: "editor", column: "contributor" }`, `canInvite`). The existing scoped sessions are kept (their tables are `{ news: "editor", events: "editor" }` and `{ news: "contributor" }`).
  - `mcp-tool-list.test.ts`: the first test adds `tableEditor` and `delegate` callers; expect `delegate/free` to differ from `editor/free` and from `manager/free`, `names(delegate)` to contain `invite_user` and `list_users` and not `empty_trash`, `tableEditor/free` to equal `scopedEditor/free` (same rights: publish, no anyMedia, no people), and `toolListCache.size` to equal the number of distinct rights shapes times plans; `it("a user whose roles change gets the new rights' list")` replaces the role test (`UPDATE users SET roles = '{"*":"manager"}'`); `it("tools/list for a role-table key reads D1 as often as for a plain editor key")` (send both through `app.request` with `{ ...env, DB: countingDb(env.DB).db }` from `fixtures/count-db.ts`; equal `calls.length`).
  - `mcp.test.ts`: `it("invite_user and update_user refuse role and collections with the 0.36.0 hint")` (isError text contains `role and collections became one table in 0.36.0`); `it("no tool gives submitter")` (`invite_user` with `roles: { inquiries: "submitter" }` is refused before the tool runs); `it("a delegate's invite_user needs roles and stays within the bound")`; `it("update_user takes canInvite and invitedBy: null")`.
- [ ] **Step 2: Run** `npx vitest run worker/test/mcp-tool-list.test.ts worker/test/mcp.test.ts` — expected FAIL.
- [ ] **Step 3: Implement**, then `npx vitest run worker/test/mcp-snapshots.test.ts -u` and read the diff: only the sessions and texts named above change.
- [ ] **Step 4: Run** `npx vitest run worker/test/mcp*.test.ts worker/test/oauth.test.ts`, `grep -rn "scope\.ts\|scopeOf" worker/src` (expected: nothing), and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat: MCP rights by role table — tool list cache by rights, instructions name the roles, people tools for delegates`.

---

### Task 10: CLI — `--roles`, `users update`, and the commands that set up users

**Model:** mid-tier OK.
**Spec:** Surfaces > CLI (all bullets); Independent invitees (Form); Refusals (none new).

**Files:**
- Modify: `cli/src/commands/users.ts` (`usersAdd`, `usersUpdate`, `usersList`, `registerUsers`; delete `usersSetRole`, `usersSetCollections`, `usersRename`), `cli/src/commands/php.ts` (render user `{ "*": "reader" }`; the existence check compares `rolesJson(found.roles)` with `{"*":"reader"}`; error text `…change it with femtocms users update femtocms-render --roles reader, then run this again`), `cli/src/commands/guide.ts` (`--roles inquiries=submitter`, `--roles reservations=submitter`, `--roles reservations=reader`, `--roles applications=submitter`; "scopes" becomes "roles"), `cli/src/commands/admin.ts` (`login` prints `Logged in as <name> (<describeRoles(user.roles)>)`)
- Modify: `worker/src/core/roles.ts` (delete `canManageRole`)
- Test: `cli/test/users.test.ts`, `cli/test/php-command.test.ts`, `cli/test/guide.test.ts`, `cli/test/admin.test.ts`, `cli/test/commands.test.ts`, `cli/test/message.test.ts`

**Interfaces:**
- Consumes: Task 1 (`parseRolesArg`, `formatRolesArg`, `describeRoles`, `canManageUser`, `rolesJson`); the HTTP surfaces of Tasks 4, 5, 7.
- Produces:
  - `export interface UserRecord { id: string; name: string; roles: Record<string, string>; canInvite: boolean; invitedBy: string | null; createdAt: string; removedAt: string | null }`
  - `export function usersAdd(client: FemtoClient, name: string, roles: string, canInvite?: boolean): Promise<{ user: UserRecord; restored: boolean }>`
  - `export function usersUpdate(client: FemtoClient, name: string, o: { roles?: string; canInvite?: boolean; independent?: boolean; name?: string }): Promise<{ user: UserRecord; widerInvitees?: string[] }>`

Commands: `users add <name> --roles <table> [--can-invite]`; `users update <name> [--roles <table>] [--can-invite | --no-can-invite] [--independent] [--name <new>]` (nothing given: `Error("Give --roles, --can-invite, --no-can-invite, --independent or --name")` before any request; prints `Updated <name>: <formatRolesArg>` and, with `widerInvitees`, a second line `Now wider than <name>: <list>. A manager or admin decides whether to narrow them.`); `users list` columns `name, roles, invites, invited by, state, active keys, created` (roles in the short form; invites `yes` or `-`; invited by the delegate's name, else `-`; active keys `-` where `canManageUser(me, u)` is false, `me` from `GET /api/me`). Hidden options `--role <r>` and `--collections <c>` on `users add` and `users update`, and hidden commands `users set-role`, `users set-collections`, `users rename` (`.allowUnknownOption().allowExcessArguments()`), each throwing through `guarded`: `--role and --collections became --roles in 0.36.0: femtocms users add <name> --roles editor, or --roles news=editor,column=editor (change one with femtocms users update <name> --roles ...)` and `users <cmd> was removed in 0.36.0: use femtocms users update <name> --roles <table> (or --name <new>)`.

- [ ] **Step 1: Write the failing tests** in `cli/test/users.test.ts` (replace the set-role, set-collections and rename tests):
  - `it("users add --roles sends the parsed table; a bare role is '*'")` (`--roles reader,news=editor` → body `{ name, roles: { "*": "reader", news: "editor" } }`; `--can-invite` adds `canInvite: true`)
  - `it("users add without --roles is refused by commander and sends nothing")`
  - `it("users update sends only what is given")` (`--roles editor` → `{ roles: { "*": "editor" } }`; `--no-can-invite` → `{ canInvite: false }`; `--independent --can-invite` → `{ invitedBy: null, canInvite: true }`; `--name aki` → `{ name: "aki" }`; nothing → the error, no request)
  - `it("users update prints the invitees now wider")`
  - `it("users list shows roles in the short form, invites, invited by, and - for users the caller cannot manage")` (as a delegate: own invitees counted, others `-`)
  - `it("--role, --collections, set-role, set-collections and rename name the new form and send nothing")`
  - `it("a --roles syntax error is refused before any request")`
  - `php-command.test.ts`: the render user is created with `{ "*": "reader" }`; an existing render user with `{ "*": "editor" }` is refused with the new text. `guide.test.ts`: recipes contain `--roles inquiries=submitter` and no `--role `. `admin.test.ts`: login prints `Logged in as hanako (editor in news)`.
- [ ] **Step 2: Run** `npx vitest run cli/test/users.test.ts cli/test/php-command.test.ts cli/test/guide.test.ts cli/test/admin.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** the commands above.
- [ ] **Step 4: Run** `npm run build:worker`, `npx vitest run cli/test`, and `npm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat(cli): --roles and users update replace --role, --collections, set-role, set-collections and rename`.

---

### Task 11: Reference and README

**Model:** mid-tier OK.
**Spec:** Docs (all bullets); Independent invitees; Activity log (detail shapes, the note about rows before 0.36.0).

**Files:**
- Modify: `docs/reference.md` (sections: Users and roles; replace "Scope: limit a user to some collections" with "Role table: a role per collection"; new "Delegated invites" after it; "What a manager may do with people"; Submitter; Private files; Media and files; Uploading; Activity log (visibility table and `detail` shapes); Your own keys ("Be invited" row); Two worked examples; From build to handover (a department head who is a delegate); CLI; HTTP API; MCP tools; Export and import; Upgrade; Database version (19)), `README.md` (roles paragraph; use-case table row "a department runs its own part")
- Test: none new; `grep -n -- "--role \|--collections\|set-role\|set-collections\|users rename\|scope" docs/reference.md README.md` shows no stale use

- [ ] **Step 1:** Write the reference sections from the spec, with every CLI line using `--roles`, every HTTP body using `roles`, `canInvite`, `invitedBy: null`, the worked "no wider" example from the spec's Delegated invites (`news (editor; you are contributor)`), and the database version 19 line.
- [ ] **Step 2: Run** the grep above — expected only historical mentions (the upgrade note naming the removed flags).
- [ ] **Step 3: Commit** `docs: role table, delegated invites and independent invitees in the reference and README`.

---

### Task 12: CHANGELOG, upgrade notes, version 0.36.0 and the full gate

**Model:** mid-tier OK.
**Spec:** Docs (CHANGELOG, upgrade notes; Upgrade Action needed); Storage and migration ("Upgrade prints **Action needed**").

**Files:**
- Modify: `CHANGELOG.md` (`## 0.36.0 (2026-12-21)`), `cli/assets/upgrade-notes.json` (one note per Action needed item, `"version": "0.36.0"`, `"render": false`, `"php": false`), `package.json` (`"version": "0.36.0"`)
- Test: `cli/test/upgrade-notes.test.ts` (unchanged; it checks the notes match the CHANGELOG)

- [ ] **Step 1: Write** the CHANGELOG entry: an intro sentence (one role table per user, delegated invites, database version 19); `### Action needed` with exactly these items, each also an upgrade note:
  - `Run femtocms upgrade (database version 19). Existing users move to role tables by themselves: a user without collections gets {"*": "<role>"}, a user limited to collections gets that role in each of them.`
  - `CLI: users add and users update take --roles (news=editor,column=editor, or a bare role for every other collection); --role and --collections are refused with a hint. users set-role, users set-collections and users rename are removed: use users update <name> --roles ... / --name <new>.`
  - `HTTP API: POST and PATCH /api/users take roles (a table such as {"*": "reader", "news": "editor"}) in place of role and collections, which are refused (422) with a hint. Users in answers and exports have roles, canInvite and invitedBy in place of role and collections.`
  - `MCP: invite_user and update_user take roles in place of role and collections, which are refused with a hint. Clients read the new schema on connect.`
  `### Added` (role tables with `"*"` and `visitor`; `canInvite` and delegates; independent invitees; `widerInvitees`; the delegate's log view; MCP sessions and snapshots), `### Changed` (database version 19; media rights wording; the activity staff view; `GET /api/me`; the tool list cache key; export shape and reading 0.35 files), `### Removed` (the flags, commands and fields above).
- [ ] **Step 2: Write** the four upgrade notes (texts identical to the four Action needed items) and set the version.
- [ ] **Step 3: Run** the full gate `npm run build:worker && npm run typecheck && npm test && npm run build > /private/tmp/claude-501/s/072172784103/scratchpad/gate-0360.log 2>&1; echo $?` and read the tail — expected exit 0, every test passing (known noise only).
- [ ] **Step 4: Commit** `chore: release notes, upgrade notes and version 0.36.0`.

---

## After the plan (not a task here)

The spec's "Real Cloudflare acceptance" (a throwaway site deployed with the 0.35.0 CLI, then upgraded; five checks) touches a Cloudflare account, which these tasks never do. Run it only with the owner's go-ahead, after Task 12, and destroy the site afterwards.
