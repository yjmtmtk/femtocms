# femtocms manager role, people from MCP, trash without a typed confirmation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A fifth role, `manager`, between admin and editor, who adds, re-roles, removes and invites managers, editors and contributors (CLI, HTTP and MCP alike) and empties the trash; emptying the trash and `reset` need no typed confirmation anywhere.

**Architecture:** Schema 9 (`0007_v9.sql`) rebuilds `users` with the new role in its CHECK, keeping `keys`' foreign key. `roles.ts` (pure, shared with the CLI) gains `MANAGER_ROLES`, `canManagePeople` and `canManageRole`; every people and key operation in the core checks the caller against the target's current role and the requested role, and a manager's writes carry that condition in SQL, so a race answers `forbidden`. The handover text moves into a pure core module so MCP's new `invite_user` returns exactly the CLI's text; the MCP server derives its tools and instructions from one rights record per role.

**Tech Stack:** TypeScript, Cloudflare Workers (Hono), D1, R2, vitest (+ `@cloudflare/vitest-plugin` for `worker/test`), commander CLI, MCP SDK, zod.

**Spec:** `docs/superpowers/specs/2026-12-16-femtocms-manager-role-design.md` (commit ea0186d). Read all of it; "Calls made after the builder check" binds like the rest.

## Global Constraints

- Gate before the final review: `npm run build:worker && npm run typecheck && npm test && npm run build` (CLI tests need `npm run build` first).
- Code, comments, docs, messages and CHANGELOG in English. CHANGELOG entries go under a new `## Unreleased` heading above `## 0.16.0 (2026-12-16)`. Every commit message ends with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Philosophy (spec): "very small; remove before add; AI is the UI; AI may do undoable operations; refinement over compatibility before 1.0 (removing the confirmation parameters is fine, with a CHANGELOG line)."
- Budgets (spec): "Free plan budgets as in 0.16.0 (50 D1 queries per invocation, 10 ms CPU); these are small user-table operations."
- Role order (spec): "`admin` > `manager` > `editor` > `contributor` > `reader`."
- The manager rule (spec): "A manager acting on a user checks the **target's current role** and the **requested role**: both must be manager, editor or contributor." Readers and admins (and `u_owner`) are out of a manager's reach; "A manager may act on themselves"; "No 'last manager' guard".
- Race safety (spec): "a manager's UPDATE, key INSERT and key revoke carry the target-role condition in SQL (e.g. `AND role IN ('manager','editor','contributor') AND id != 'u_owner'`), and an unchanged row answers `forbidden`."
- Anti-goals (spec, verbatim): "A manager able to touch an admin or `u_owner` in any way (change role, remove, issue or revoke their keys)." "A manager able to create an admin, directly or by changing a role." "The CLI and MCP disagreeing about what a manager may do." "Needing the production company for routine staff changes after delivery (joining, leaving, handing the manager role to a successor)."
- Unchanged (spec Non-goals): who can deploy, `destroy`, export, import, manage collections, the webhook, delete or prune media, restore media or collections, `reset` (admin); `u_owner`'s protections; no email sending, no invite URLs or tokens, no per-key permissions, no delayed emptying.
- Hints (spec): "The hint texts that today say 'Ask an admin' for things a manager can now do (people, emptying the trash) say 'Ask a manager or admin'. Hints about things only admins do keep 'admin'." Every user-facing role list names manager where a manager qualifies.
- `destroy` keeps sending `confirm` (old Workers require it); the new Worker ignores it.
- Schema 8 → 9 through one new file `worker/migrations/0007_v9.sql` and `SCHEMA_VERSION = 9` (keep the comment listing the files). Schemas 3–8 upgrade in place through `dev`, `deploy` and `upgrade`.
- `femtocms guide` gets nothing. No new dependencies. `worker/src/public/embed.client.js` and `dist/` are generated: never commit them.

## Review Focus

1. **Restore.** A manager's `users add` / `invite_user` with the name of a *removed* admin or reader is `forbidden`; the user stays removed with its old role and gets no key (Task 2 test `a manager cannot restore a removed admin or reader`; Task 5 test `a refused invite writes nothing`).
2. **Race.** An admin promotes the target to admin between the manager's read and write: update, remove, key create and key revoke answer `forbidden` and change nothing; in particular `createKey(..., { replace: true })` must not revoke the now-admin's keys when its own insert was refused (Task 2 tests `a promotion between a manager's read and write changes nothing` and `replace never revokes an admin's keys when the manager's insert was refused`).
3. **Key by id, OAuth children.** A manager revoking an admin's key, or an admin's OAuth child key, by id is `forbidden`; `keys list` for a manager never shows admin or reader keys, children included; a manager's own OAuth child key carries the manager's tools (Task 2 test `a manager cannot see or revoke an admin's or a reader's keys, OAuth children included`; Task 5 test `a manager connected by OAuth gets the manager's tools`).
4. **Re-invite.** `invite_user` for an active user never changes the role: a different `role` is `conflict` with no key made; the same or no role gives a new key; an active admin re-invited by a manager is `forbidden` with no key (Task 5 test `re-inviting never changes a role`).
5. **Rename only.** An `update_user` / `users rename` that sends only `name` for an admin, `u_owner` or a reader is `forbidden` for a manager (the requested-role check has nothing to check, so the target check must still run) (Task 2 test `a manager cannot rename an admin, the owner or a reader`).

## Decisions the spec left to the builder (ledger)

Each line: the ruling, then what it costs if wrong.

- **Migration mechanics.** `PRAGMA defer_foreign_keys = on;` create `users_new` (no `IF NOT EXISTS`) → copy with `rowid` → `DROP TABLE users` → `ALTER TABLE users_new RENAME TO users` → `PRAGMA defer_foreign_keys = off;` → version row. The final `= off` is required: checked on SQLite 3 on 2026-12-16, the DROP's implicit delete counts deferred violations for every key and `COMMIT` then fails with `FOREIGN KEY constraint failed`; switching the pragma off clears that count (every key still has its user, so nothing real is cleared). Copying `rowid` keeps `users list`'s tie order (`created_at DESC, rowid DESC`). No `IF NOT EXISTS` on `users_new`: a whole re-run over schema 9 works, a leftover half state stops instead of being reused. Cost if wrong: the upgrade fails on D1 at commit; Task 1's local tests and the acceptance run catch it. Fallback if D1 differs from SQLite: rebuild `keys` too (`keys_new REFERENCES users_new`, drop `keys`, drop `users`, rename `users_new`, rename `keys_new`, recreate `keys_user` and `keys_parent`), so nothing is ever orphaned.
- **Role helpers in `roles.ts`.** `MANAGER_ROLES`, `canManagePeople(role)` (admin, manager), `canManageRole(actor, target)` (admin: all; manager: `MANAGER_ROLES`). The CLI uses `canManageRole` for the `-` column. Cost if wrong: none functionally.
- **Guard.** `requireManager(ctx)` in `context.ts` beside `requireAdmin`, used by every people and key operation and by `emptyTrash`. Message `This operation requires the manager or admin role`, hint `Ask a manager or admin to do this.` `requireAdmin` keeps `Ask an admin to do this.`
- **Exact refusal texts** (all `forbidden`): target admin or `u_owner` — message `A manager cannot change an admin`, hint `Only an admin can change an admin. Ask the site's administrator.`; target reader — message `A manager cannot change a reader`, hint `A reader is a service account (such as a website's server) that the site's administrator sets up. Ask the site's administrator.`; requested `admin` or `reader` — message `A manager cannot give the <role> role`, hint `A manager can give the roles manager, editor and contributor. Ask the site's administrator for anything else.` Requested role is checked before the target.
- **An unchanged conditional write** re-reads the target: removed meanwhile → today's answer for a removed user (not_found, or idempotent `removeUser`, or `conflict` for a concurrent restore); otherwise the refusal for its current role. Cost if wrong: a wrong code in a race; Review Focus 2 pins the important one.
- **`--confirm` on `trash empty`** becomes commander's unknown-option error (no request is sent); the CHANGELOG says scripts must drop it. Cost if wrong: one release of broken scripts, announced.
- **MCP parameter names.** `invite_user`, `update_user`, `remove_user` name the target `user` (a name or an id, as the CLI's `<name>` arguments); `update_user`'s `name` is the new name. The spec wrote `{ id or name, role?, name? }`, which would make `name` mean two things.
- **`invite_user` check order:** role allowed for the caller → target in reach (existing user) → reader (`bad_request`) → role conflict (existing active user) → website. The spec lists the conflict before the reach check; `forbidden` is the truer answer for an admin target, and its hint does not send the AI to `update_user`, which would be refused too. Cost if wrong: an admin target answers `forbidden` instead of `conflict`.
- **`invite_user` role default.** Omitted `role`: `editor` for a new or removed user (spec: "`role` defaults to `editor`"), the user's own role for an active one.
- **`inviteUser` is core** (`worker/src/core/invite.ts`) and composes the message itself (`ctx.siteName`, `ctx.origin`, `VERSION` from `worker/src/version.ts`), so every check, the website's included, runs before a write. It reuses `addUser` and `createKey`; there is no new HTTP route (the CLI's `keys create --invite` composes the same text as today). Cost if wrong: none; a later HTTP route can call it.
- **`users list` key column.** The CLI also calls `GET /api/me` and shows `-` where `!canManageRole(me.role, user.role)`; JSON `activeKeys: null` there.
- **Role lists.** "editor or admin" becomes "editor, manager or admin" and "contributor, editor or admin" becomes "contributor, editor, manager or admin" in every message, hint, tool description, CLI help, the OAuth page and the docs where a manager qualifies (publishing, editing published entries, alt text, replace, drafts, revisions, `/mcp`), including the contributor's publish hint. The reader's `Ask an admin to do this, or to change your role.` stays (a manager cannot change a reader). The handover's contributor line (`… an editor or the owner publishes.`) stays: the spec changes only the editor line and adds the manager line.
- **Instructions oracle.** `worker/test/fixtures/mcp-instructions-0.5.ts` becomes `worker/test/fixtures/mcp-instructions.ts` (`expectedInstructions(ctx)`), updated to the new texts for contributor, editor, manager and admin; the byte-identical test stays the guard for the restructured builder.
- **deploy's summary** keeps `Site name: <name>` (without "used for --confirm in trash empty").

---

### Task 1: The `manager` role and schema 9

**Files:**
- Create: `worker/migrations/0007_v9.sql`
- Modify: `worker/src/core/roles.ts`, `worker/src/core/schema.ts`
- Test: `worker/test/access.test.ts`, `worker/test/migrations.test.ts`, `worker/test/transfer.test.ts`, `cli/test/schema-check.test.ts`, `cli/test/local-runner.test.ts`, `cli/test/deploy.test.ts` (version numbers only)

**Interfaces:**
- Produces (`roles.ts`): `type UserRole = "admin" | "manager" | "editor" | "contributor" | "reader"`; `USER_ROLES` in that order; `MANAGER_ROLES: readonly UserRole[] = ["manager", "editor", "contributor"]`; `isStaff` and `canPublish` include `manager`; `canManagePeople(role: Role): boolean`; `canManageRole(actor: Role, target: UserRole): boolean`. Doc comments name manager.
- Produces: `SCHEMA_VERSION = 9`; the `users` CHECK accepts `manager`.
- Note: until Task 5 a manager on `/mcp` gets the editor's tools with a contributor-shaped text; nothing pins that in between.

- [ ] **Step 1: Write the failing tests**
  - `access.test.ts`: `contexts` gains `manager`; `expected.manager = row(o, o, o, o, o, o, o, o, o, o, o, F)` (as editor). `the role helpers` asserts `USER_ROLES` `["admin","manager","editor","contributor","reader"]`, `isStaff` → `["admin","manager","editor","contributor"]`, `canPublish` → `["admin","manager","editor"]`, `canManagePeople` → `["admin","manager"]`, `MANAGER_ROLES` `["manager","editor","contributor"]`, and for every actor in `[...USER_ROLES, "public"]` × target in `USER_ROLES`: `canManageRole(a, t) === (a === "admin" || (a === "manager" && MANAGER_ROLES.includes(t)))`.
  - `migrations.test.ts`:
    - The first test: migration list ends `"0007_v9.sql"`, version `"9"`; `user("u_4", "mia", "manager")` succeeds; `member` still `/CHECK/`, `hana`/`Hana` still `/UNIQUE/`, a key for `u_nobody` still `/FOREIGN KEY/`. Other tests that apply everything expect `"9"`.
    - `schema 8 → 9 keeps every user and key, and keys still reference users` — apply all but `0007_v9.sql`; insert `u_owner` (admin), `u_ed` (editor), `u_web` (reader), `u_gone` (contributor, removed), two of them with the same `created_at`; keys: the owner's (`hashKey(KEY)`), an OAuth child of it (`parent_key_id`, `client_id`), one for `u_ed`, one revoked. Record `SELECT rowid, * FROM users ORDER BY rowid` and `SELECT * FROM keys ORDER BY id`. Apply all → both equal before; `pragma_foreign_key_check` returns no rows; `sqlite_master.sql` of `keys` still contains `REFERENCES users(id)`; a key for `u_nobody` rejects `/FOREIGN KEY/`; `UPDATE users SET role = 'manager' WHERE id = 'u_ed'` works; `resolveCaller(env, "Bearer " + KEY)` → `{ role: "admin", user: { id: "u_owner", name: "owner" } }`.
    - `0007_v9.sql runs again over a schema 9 database and keeps every user and key` — apply all, seed as above, `env.DB.batch(v9.queries.map(prepare))` succeeds, rows and keys unchanged, version `"9"`.
    - `a failing 0007_v9.sql leaves the old users table` — at schema 8 with the seed, `env.DB.batch([...v9.queries, "INSERT INTO no_such_table VALUES (1)"])` rejects; `users`' `sqlite_master.sql` has no `manager`; rows, keys and version `"8"` unchanged; `pragma_foreign_key_check` empty.
    - `schemaState`: `SCHEMA_VERSION` 9; `"9"` current; `"3"`…`"8"` upgradable; `"10"`, `"11"` newer.
  - `transfer.test.ts`: `export and import keep manager users` (export lists `{ role: "manager" }`; importing it into an empty site gives the row with `role = 'manager'`); `an unknown role is an issue at users[i].role` (`"owner"` → issue path `users[0].role`, expected `admin | manager | editor | contributor | reader`).
  - CLI tests: every pinned current version `"8"` → `"9"` (`schema-check.test.ts` state test: `"8"` now upgradable, `"9"` current, `"10"` newer; `local-runner.test.ts`: "0002 to 0007 are applied … version 9"; `deploy.test.ts` `CURRENT_DB` and the "(its schema is not version 9)" texts). The `schema 8 index writes` tests stay (they mean ≥ 8).
- [ ] **Step 2: Run** `npx vitest run worker/test/access.test.ts worker/test/migrations.test.ts worker/test/transfer.test.ts` — Expected: FAIL (no manager, version 8).
- [ ] **Step 3: Implement.** `roles.ts` as in Interfaces. `0007_v9.sql` (the statements are the ruling; write a header comment like 0006's that says why the table is rebuilt, why the pragma is switched off at the end, and never to rename the old table first):

```sql
PRAGMA defer_foreign_keys = on;
CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','manager','editor','contributor','reader')),
  created_at TEXT NOT NULL,
  removed_at TEXT
);
INSERT INTO users_new (rowid, id, name, role, created_at, removed_at) SELECT rowid, id, name, role, created_at, removed_at FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
PRAGMA defer_foreign_keys = off;
UPDATE settings SET value = '9' WHERE key = 'schema_version';
```

  `schema.ts`: `SCHEMA_VERSION = 9`, the comment gains `0007_v9.sql sets 9`. If the local commit fails, apply the ledger's fallback and say so in the commit message.
- [ ] **Step 4: Run** the same command, then `npm run build && npx vitest run cli/test/schema-check.test.ts cli/test/local-runner.test.ts cli/test/deploy.test.ts`, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: manager role; schema 9 rebuilds users with the new role and keeps keys' foreign key`

### Task 2: People rules for managers (core, HTTP) and role lists in access messages

**Files:**
- Modify: `worker/src/core/context.ts` (`requireManager`), `worker/src/core/users.ts`, `worker/src/core/keys.ts` (`createKey`, `listKeys`, `revokeKey`), `worker/src/core/access.ts` (messages), `worker/src/oauth/routes.ts` (reader message), `worker/src/http/routes.ts` (section comment), `worker/test/fixtures/held-db.ts`
- Test: `worker/test/users.test.ts`, `worker/test/keys.test.ts`, `worker/test/access.test.ts`, `worker/test/http.test.ts`, `worker/test/oauth.test.ts`; text updates in `worker/test/entries.test.ts`, `worker/test/trash.test.ts`, `worker/test/media.test.ts`

**Interfaces:**
- Consumes: `MANAGER_ROLES`, `canManagePeople`, `canManageRole` (Task 1).
- Produces (`context.ts`): `requireManager(ctx: Ctx): void` (texts in the ledger; public → `unauthorized` as `requireAdmin`).
- Produces (`users.ts`): `inReachSql(ctx: Ctx, alias?: string): string` — `""` for an admin; for a manager `` ` AND ${a}role IN ('manager','editor','contributor') AND ${a}id != 'u_owner'` `` with `a = alias ? alias + "." : ""`, the list built from `MANAGER_ROLES`. `assertInReach(ctx: Ctx, target: { id: string; role: UserRole }): void` and `assertGrantable(ctx: Ctx, role: UserRole): void` (no-ops for an admin; ledger texts). `listUsers`, `addUser`, `updateUser`, `removeUser` keep their signatures and call `requireManager`.
- Produces (`keys.ts`): `createKey`, `listKeys`, `revokeKey` keep their signatures and call `requireManager`; `issueChildKey` is unchanged (no role check; the OAuth page already refuses readers).
- Produces (`held-db.ts`): `holdWrite(ctx: Ctx, match: RegExp): { ctx: Ctx; reached: Promise<void>; release: () => void }` — today's `holdEntryUpdate` generalized to the first prepared statement whose SQL matches; `holdEntryUpdate(ctx)` becomes `holdWrite(ctx, /^\s*UPDATE entries\b/i)`.

- [ ] **Step 1: Write the failing tests** (`mgr = userCtx("manager", "u_mia", "mia")` with `seedUser("u_mia", "mia", "manager")`)
  - `users.test.ts`:
    - `a manager adds, renames, re-roles and removes managers, editors and contributors` — add `ed` (editor), `m2` (manager), `cc` (contributor); `updateUser(mgr, "ed", { role: "manager" })`; `updateUser(mgr, "cc", { name: "cc2" })`; `removeUser(mgr, "m2")` revokes `m2`'s keys; removed `ed2` (editor) is restored by `addUser(mgr, { name: "ed2", role: "contributor" })` with `restored: true`.
    - `a manager cannot give admin or reader` — `addUser` with `admin` / `reader` and `updateUser(mgr, "ed", { role: "admin" })` reject with the requested-role texts (exact message and hint); `listUsers` and `ed`'s row unchanged.
    - `a manager cannot rename an admin, the owner or a reader` (Review Focus 5) — `updateUser(mgr, ref, { name: "x" })`, `updateUser(mgr, ref, { role: "editor" })` and `removeUser(mgr, ref)` for `u_owner`, `u_adm` (admin) and `u_web` (reader) reject with the target texts (admin texts for both admins); every row unchanged, their keys active.
    - `a manager cannot restore a removed admin or reader` (Review Focus 1) — removed `oldadm` (admin) and `oldweb` (reader): `addUser(mgr, { name, role: "editor" })` rejects with the admin / reader target text; both stay removed with role admin / reader.
    - `a manager may act on themselves` — `updateUser(mgr, "mia", { role: "editor" })` succeeds; then `removeUser(userCtx("manager", "u_mia2", "mia2"), "mia2")` succeeds and revokes their keys.
    - `listUsers for a manager shows everyone` — admins, readers and removed users included.
    - `a promotion between a manager's read and write changes nothing` (Review Focus 2) — for `updateUser(…, "ed", { name: "x" })` and `removeUser(…, "ed")`: `holdWrite(mgr, /^\s*UPDATE users\b/i)`, start the call, await `reached`, run `UPDATE users SET role = 'admin' WHERE id = 'u_ed'` on `env.DB`, `release()`; the call rejects with the admin target text; `ed` keeps name, `removed_at` null and active keys.
    - The existing `… are admin only` test becomes `people operations need a manager or admin`: editor, contributor, reader get `{ code: "forbidden", message: "This operation requires the manager or admin role", hint: "Ask a manager or admin to do this." }`; public `unauthorized`.
  - `keys.test.ts`:
    - `a manager creates, lists and revokes keys of managers, editors and contributors` — `createKey(mgr, "ed")`, `listKeys(mgr, "ed")`, `revokeKey(mgr, id)`.
    - `a manager cannot see or revoke an admin's or a reader's keys, OAuth children included` (Review Focus 3) — the owner's key, an `issueChildKey` child of it, a reader's key, an editor's key: `listKeys(mgr)` holds only the editor's (and mgr's own) keys; `listKeys(mgr, "owner")` and `listKeys(mgr, "web")` reject with the target texts; `revokeKey(mgr, <child id>)` and `revokeKey(mgr, <reader key id>)` reject and the keys stay active; `createKey(mgr, "owner")` and `createKey(mgr, "web")` reject and add no key.
    - `replace never revokes an admin's keys when the manager's insert was refused` (Review Focus 2) — `ed` has one active key; `holdWrite(mgr, /^\s*INSERT INTO keys\b/i)`, start `createKey(…, "ed", { replace: true })`, promote `ed` to admin at `reached`, release: rejects with the admin target text; `ed`'s key still active, no new key row.
    - `a promotion before a manager's revoke wins` — the same with `/^\s*UPDATE keys\b/i` and `revokeKey`: rejects, key active.
    - The existing admin-only test becomes `key operations need a manager or admin` (texts as above).
  - `access.test.ts` hints with the ledger's role lists: `Publishing or unpublishing requires the editor, manager or admin role`; hint `A contributor cannot publish. Call request_review and ask an editor, manager or admin to publish it.`; `Editing a published entry requires the editor, manager or admin role` (hint `… Ask an editor, manager or admin to change it.`, own-draft hint `Create your own draft, or ask an editor, manager or admin to change this one.`); `Trashing or restoring a published entry requires the editor, manager or admin role` (hint `… Ask an editor, manager or admin to do this.`); `This operation requires the contributor, editor, manager or admin role`; media `… requires the editor, manager or admin role` (hint `… ask an editor, manager or admin.`). Update the same strings in `entries.test.ts`, `trash.test.ts`, `media.test.ts`.
  - `oauth.test.ts`: the reader text is `A read key cannot use MCP; use a contributor, editor, manager or admin key.`
  - `http.test.ts`: `a manager key manages people over HTTP` — with `userKey("manager", "mia")`: `POST /api/users {name:"ed",role:"editor"}` 201; `{name:"x",role:"admin"}` 403; `PATCH /api/users/owner {name:"x"}` 403 with the admin hint; `DELETE /api/users/owner` 403; `POST /api/users/ed/keys` 201; `GET /api/keys` lists only mia's and ed's keys; `GET /api/users` lists `owner`.
- [ ] **Step 2: Run** `npx vitest run worker/test/users.test.ts worker/test/keys.test.ts worker/test/access.test.ts worker/test/http.test.ts worker/test/oauth.test.ts worker/test/entries.test.ts worker/test/trash.test.ts worker/test/media.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Order in each operation: `requireManager` → validate input → `assertGrantable` (requested role) → read target → `assertInReach` → conditional write with `inReachSql`. `addUser` restore: `… WHERE id = ? AND removed_at IS NOT NULL${inReachSql(ctx)}`. `updateUser`: `… WHERE id = ?${inReachSql(ctx)}`. `removeUser`: both batch statements conditional (keys: `AND EXISTS (SELECT 1 FROM users WHERE id = ?${inReachSql(ctx)})`). `createKey`: the INSERT's `FROM users WHERE id = ? AND removed_at IS NULL${inReachSql(ctx)}`, and the replace UPDATE gains `AND EXISTS (SELECT 1 FROM keys WHERE id = ?)` (the new key) for every caller. `listKeys`: `WHERE 1 = 1${inReachSql(ctx, "u")}`; with a user, `assertInReach` first. `revokeKey`: `assertInReach` on the key's user (read its role in `fetchKey`), and the UPDATE gains `AND user_id IN (SELECT id FROM users WHERE 1 = 1${inReachSql(ctx)})`. Unchanged writes follow the ledger. access.ts, OAuth page and the HTTP section comment (`me, users and keys (manager or admin, except /me)`) get the role lists.
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: managers manage managers, editors and contributors (race-safe conditional writes); role lists name manager`

### Task 3: Emptying the trash and `reset` without a confirmation; managers empty the trash

**Files:**
- Modify: `worker/src/core/trash.ts` (`emptyTrash`), `worker/src/core/transfer.ts` (`resetSite`), `worker/src/core/context.ts` (remove `requireConfirm`), `worker/src/core/errors.ts` (remove `confirmation_required`), `worker/src/http/routes.ts` (`DELETE /api/trash`, `POST /api/reset`), `worker/src/mcp/server.ts` (`empty_trash`, the admin's confirm line), `worker/test/fixtures/mcp-instructions-0.5.ts` (that line), `cli/src/commands/admin.ts` (remove `resolveConfirm`, `ConfirmOpts.confirm`), `cli/src/commands/content.ts` (`trashEmpty`, `trash empty`), `cli/src/commands/deploy-local.ts` (summary line)
- Test: `worker/test/trash.test.ts`, `worker/test/transfer.test.ts`, `worker/test/collections.test.ts` (drop the `requireConfirm` test), `worker/test/http.test.ts`, `worker/test/mcp.test.ts`, `cli/test/commands.test.ts`, `cli/test/deploy.test.ts`

**Interfaces:**
- Consumes: `requireManager` (Task 2).
- Produces: `emptyTrash(ctx: Ctx): Promise<{ deleted: number }>` (manager or admin); `resetSite(ctx: Ctx): Promise<{ trashed: number }>` (admin); `trashEmpty(client: FemtoClient): Promise<unknown>`; `ConfirmOpts = { isTTY?: boolean; prompter?: Prompter }` (still used by `users remove`). MCP `empty_trash` has no input. Instruction constant `TRASH_NOTE` = `empty_trash deletes everything in the trash for good and asks for no confirmation: call it only when the person asked to empty the trash.`

- [ ] **Step 1: Write the failing tests**
  - `trash.test.ts`: `emptying the trash needs no confirmation, and also removes the files from R2` (`emptyTrash(admin())` → `{ deleted: 1 }`); `a manager empties the trash; an editor cannot` (manager → deleted; editor → `forbidden` with `This operation requires the manager or admin role` / `Ask a manager or admin to do this.`).
  - `transfer.test.ts`: `needs confirm` becomes `reset needs no confirmation` (`resetSite(admin())` trashes; a manager gets `forbidden`, hint `Ask an admin to do this.`).
  - `http.test.ts`: `DELETE /api/trash` with no query → 200 `{ deleted }`; with `?confirm=anything` → 200; `POST /api/reset` with no body and with `{ confirm: "wrong" }` → 200 `{ trashed }`; the optional-body test expects reset 200 instead of `confirmation_required`; a manager key empties the trash (200), an editor key gets 403.
  - `mcp.test.ts`: admin `empty_trash` with `{}` → `{ deleted: 1 }`; its description is exactly `Permanently delete everything in the trash (entries, media files, collections). This cannot be undone, and it asks for no confirmation: call it only when the person asked to empty the trash.`; its input schema has no properties; the admin instructions contain `TRASH_NOTE` and not `confirm =`; the `not_found and confirmation_required` test keeps only `not_found`. The oracle fixture swaps the confirm line for `TRASH_NOTE`.
  - `commands.test.ts`: `trash empty sends DELETE /api/trash with no query` (`search: ""`, prints `Trash emptied (2 items)`); `trash empty --confirm x is an unknown option and sends nothing` (error output contains `unknown option '--confirm'`, no request). The `resolveConfirm` tests go.
  - `deploy.test.ts`: the destroy test also asserts the reset request's body is `{"confirm":"femtocms"}` and the trash URL keeps `?confirm=femtocms`; `destroy empties a 0.16 site, whose Worker still requires confirm` — a fake fetch that answers 400 `confirmation_required` unless `confirm` equals the site name: `runDestroy` returns true. The summary test: `Site name: femtocms` and no `--confirm in trash empty`.
- [ ] **Step 2: Run** `npx vitest run worker/test/trash.test.ts worker/test/transfer.test.ts worker/test/collections.test.ts worker/test/http.test.ts worker/test/mcp.test.ts` and `npm run build && npx vitest run cli/test/commands.test.ts cli/test/deploy.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `emptyTrash` calls `requireManager`; `resetSite` keeps `requireAdmin`; both lose the parameter. The routes ignore any `confirm`. The MCP `empty_trash` stays admin-only here (Task 5 adds managers). `trash empty` description `Empty the trash: delete everything in it for good (manager or admin)`; no option. `emptySite` in `deploy.ts` is unchanged. Summary line `Site name: ${out.name}`.
- [ ] **Step 4: Run** the same commands, then `grep -rn "confirmation_required\|requireConfirm\|resolveConfirm" worker/src cli/src` (Expected: no output), then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat!: emptying the trash and reset need no typed confirmation; managers empty the trash`

### Task 4: The handover text as a shared pure module, with a manager line

**Files:**
- Create: `worker/src/core/handover.ts` (moved from `cli/src/commands/handover.ts`, which is deleted)
- Modify: `cli/src/commands/admin.ts` (import; `isHttpUrl` → `isWebsiteUrl`)
- Test: `cli/test/handover.test.ts`

**Interfaces:**
- Produces (`handover.ts`, pure like `roles.ts`, header comment says so): `type HandoverRole = Exclude<UserRole, "reader">`; `interface HandoverInput` (unchanged fields); `handoverMessage(input: HandoverInput): string`; `isWebsiteUrl(s: string): boolean` (absolute `http:` or `https:` URL with a host).

- [ ] **Step 1: Write the failing tests** (`cli/test/handover.test.ts`, imports from `../../worker/src/core/handover`)
  - `ROLE_LINES`: contributor unchanged; `editor: "Editors write, publish and unpublish entries."`; `manager: "Managers write, publish and unpublish entries, add and remove managers, editors and contributors, and empty the trash."`; admin unchanged. `has the exact role line for every role` iterates the four.
  - `isWebsiteUrl` — `https://cafe.example.com` and `http://localhost:8080` true; `ftp://x`, `cafe.example.com`, `https://`, `` false.
  - `keys create --invite for a manager prints the manager line` (fake server: the user has role `manager`).
- [ ] **Step 2: Run** `npm run build && npx vitest run cli/test/handover.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the move; `keysCreate` validates `--website` with `isWebsiteUrl` (same error text as today).
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `refactor: the handover text is a pure core module; it gains a manager line`

### Task 5: MCP for five roles: people tools and `empty_trash` for managers

**Files:**
- Create: `worker/src/core/invite.ts`, `worker/test/invite.test.ts`, `worker/test/fixtures/mcp-instructions.ts` (renamed from `mcp-instructions-0.5.ts`)
- Modify: `worker/src/mcp/server.ts`
- Test: `worker/test/invite.test.ts`, `worker/test/mcp.test.ts`, `worker/test/oauth.test.ts`

**Interfaces:**
- Consumes: Task 2's rules and functions, `emptyTrash(ctx)` (Task 3), `handoverMessage`, `isWebsiteUrl` (Task 4), `VERSION`.
- Produces (`invite.ts`): `inviteUser(ctx: Ctx, input: { user: unknown; role?: unknown; label?: unknown; website?: unknown; replace?: unknown }): Promise<{ user: UserInfo; keyId: string; message: string }>`. `requireManager` first; checks in the ledger's order; then `addUser` (new or removed name) and `createKey(ctx, user.id, { label, replace })`; `message = handoverMessage({ siteName: ctx.siteName, url: ctx.origin, key, userName: user.name, role, version: VERSION, website })`; no local-site warning (spec: the 127.0.0.1 URL shows it). Texts: reader → `bad_request`, message `<name> is a reader, and readers cannot use MCP, so there is no handover message`, hint `Use this key on a server and read through the HTTP API.` (the CLI's); role conflict → `conflict`, message `User "<name>" is already <a|an> <role>`, hint `Re-inviting never changes a role: change it with update_user (CLI: femtocms users set-role <cliArg(name)> <role>).`; website → `bad_request` `website must be an absolute http:// or https:// URL`; `replace` must be a boolean (`validation_failed`, as the HTTP key route).
- Produces (`server.ts`): `interface McpRights { publish: boolean; people: boolean; emptyTrash: boolean; admin: boolean }`; `mcpRights(role: UserRole): McpRights` (from `canPublish`, `canManagePeople`, `role === "admin"`). `buildMcpServer(ctx)` keeps its signature and registers groups through `registerCollectionTools`, `registerEntryTools`, `registerMediaTools`, `registerTrashTools`, `registerPeopleTools`, each `(server: McpServer, ctx: Ctx, rights: McpRights) => void`; `instructions(ctx, rights)` builds the text from the rights.
- People tools (core checks run inside each): `list_users` {} → `{ items }` (READ); `invite_user` { user, role?, label?, website?, replace? } → `{ user, keyId, message }`; `update_user` { user, role?, name? } → `{ user }`; `remove_user` { user } → `{ user }`; the three are DESTRUCTIVE. `role` is `z.enum` over `USER_ROLES`, so a manager asking for `admin` reaches the core's `forbidden`. Descriptions:
  - `list_users`: `List every user of this site, removed ones too (removedAt set): id, name, role, createdAt, removedAt. Admins and readers are listed too, so you can see who has access.`
  - `invite_user`: `Give a person access: creates the user when the name is new (role defaults to editor), brings back a removed user of that name, or gives an active user a new key (their role never changes here; use update_user). Returns { user, keyId, message }: message is a short note with the new key for that person; send it only to them. A manager can invite managers, editors and contributors.`
  - `update_user`: `Rename a user and/or change their role. A manager can change managers, editors and contributors, and give only those roles.`
  - `remove_user`: `Remove a user and revoke all of their keys at once. Their entries keep their name. invite_user with the same name brings them back with a new key.`
- Instructions (exact new lines; everything else as today, with the ledger's role lists):
  - contributor and editor `You cannot:` end with `- create or change collections, or delete or prune media (an admin does these)` and `- empty the trash, or add, change or remove people (a manager or admin does these)` (replacing today's two admin-only lines).
  - manager: `As a manager you can:` + the editor's three lines + `- add, change and remove people who are managers, editors or contributors (invite_user, update_user, remove_user); list_users shows everyone who has access` + `- empty the trash (empty_trash)`; `You cannot:` + `- create or change collections, or delete or prune media (an admin does these)` + `- change, remove or invite an admin or a reader, or make anyone an admin or a reader (only an admin can)`; workflow as the editor's; tail: the editor's `delete_entry …` line, `TRASH_NOTE`, `PEOPLE_NOTE`.
  - admin tail: `There are no tools for users and keys: …` becomes `PEOPLE_NOTE` followed by `Listing and revoking single keys, and the rebuild webhook, are in the CLI and the HTTP API.`
  - `PEOPLE_NOTE` = `invite_user returns message, a short note with the person's new key: send it only to that person (for example by email with your own tools) and never put it anywhere public. Re-inviting someone gives them a new key and never changes their role (update_user does); replace: true also revokes their other keys. remove_user revokes all of their keys; invite_user with the same name brings them back.`
  - The registration comment states the new reason: people tools exist for managers and admins because the core's role checks keep a manager away from admins and readers and `destructiveHint` lets the client ask the human first; key listing, single-key revoking and the webhook stay off MCP.

- [ ] **Step 1: Write the failing tests**
  - `invite.test.ts` (`mgr` as in Task 2; `keyOf = (m) => /^Key: +(\S+)$/m.exec(m)![1]`):
    - `inviteUser creates an editor by default and returns the CLI's handover text` — `inviteUser(mgr, { user: "Tanaka" })`: role `editor`; `message === handoverMessage({ siteName: env.SITE_NAME, url: ORIGIN, key: keyOf(message), userName: "Tanaka", role: "editor", version: VERSION })`; `resolveCaller` with that key → editor `Tanaka`; `keyId` is that key's id.
    - `website adds the Website line; a bad website writes nothing` — `https://cafe.example.com` → the line `Website: https://cafe.example.com   (its pages show the CMS content)`; `ftp://x` → `bad_request`, no user `x2` created.
    - `re-inviting never changes a role` (Review Focus 4) — active editor `ed`: no role → new key, role editor, 2 active keys; `role: "editor"` → a third key; `role: "manager"` → `conflict` with the exact texts, key count unchanged; `replace: true` → exactly one active key.
    - `inviting a removed user restores them with a new key` — removed contributor `cc`, no role → restored as editor with one active key.
    - `a refused invite writes nothing` (Review Focus 1) — manager: `role: "admin"` and `role: "reader"` → `forbidden`; active `owner` → `forbidden` (admin text); removed admin `oldadm` → `forbidden`, still removed; active reader `web` → `forbidden` (reader text). Admin: new user `svc` with `role: "reader"` → `bad_request` (reader texts). After each, user and key counts are unchanged.
  - `mcp.test.ts`:
    - Tool lists: `managerTools = [...editorTools, "empty_trash", "invite_user", "list_users", "remove_user", "update_user"].sort()`; `adminTools` gains the four people tools; contributor and editor lists unchanged. `invite_user`, `update_user`, `remove_user`, `empty_trash` have `destructiveHint: true`; `list_users` `readOnlyHint: true`.
    - `no role below manager sees people tools; no role has key tools` — replaces `no role sees any user or key tool`: contributor and editor names match no `/user/`; `create_key`, `list_keys`, `revoke_key` are not found for all four roles; no instructions mention them.
    - `a manager invites, re-invites, promotes and removes over MCP` — `invite_user { user: "Tanaka", website: "https://cafe.example.com" }` → `{ user: { name: "Tanaka", role: "editor" }, keyId, message }`; the key in it connects and lists the editor's tools; a second `invite_user { user: "Tanaka" }` → a new key, role editor; `update_user { user: "Tanaka", role: "manager" }` → manager; `update_user { user: "owner", role: "editor" }` → isError `forbidden`, hint `Only an admin can change an admin. Ask the site's administrator.`; `invite_user { user: "svc", role: "reader" }` → `forbidden`; `empty_trash {}` → `{ deleted }`; `remove_user { user: "Tanaka" }` → `removedAt` set, Tanaka's keys get 401; `list_users` includes `owner` (admin).
    - Instructions: the oracle test covers contributor, editor, manager (`mia`) and admin byte for byte; first line `You are connected as "mia" (manager) on "<site>".`; the editor's text contains neither `invite_user` nor `empty_trash`; the `users and keys.*CLI` assertion goes; the admin contains `PEOPLE_NOTE`.
    - `a tool the role lacks is not found when called by name` gains `[editor, "empty_trash", {}]` and `[editor, "invite_user", { user: "x" }]`.
  - `oauth.test.ts`: `a manager connected by OAuth gets the manager's tools` (Review Focus 3) — the code/verifier flow with `userKey("manager", "mia")`; the child key's `tools/list` contains `invite_user` and `empty_trash`, not `create_collection`; `findActiveKey` gives role `manager`.
- [ ] **Step 2: Run** `npx vitest run worker/test/invite.test.ts worker/test/mcp.test.ts worker/test/oauth.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `invite.ts`, the rights record, the split registration and the role-driven instructions; update the oracle fixture to the texts above (it stays a literal copy, not an import of the builder).
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: MCP people tools (list_users, invite_user, update_user, remove_user) and empty_trash for managers; tools and instructions by role`

### Task 6: CLI for managers

**Files:**
- Modify: `cli/src/commands/users.ts` (`usersList`, help texts), `cli/src/commands/admin.ts` (`keys` help), `cli/src/commands/content.ts` (`(editor or admin)` help strings)
- Test: `cli/test/users.test.ts`, `cli/test/commands.test.ts`

**Interfaces:**
- Consumes: `canManageRole` (Task 1).
- Produces: `usersList(client: FemtoClient): Promise<{ items: (UserRecord & { activeKeys: number | null })[] }>` — `GET /api/users`, `GET /api/keys` and `GET /api/me` (in parallel); `activeKeys` null where `!canManageRole(me.role, user.role)`.

- [ ] **Step 1: Write the failing tests**
  - `users.test.ts`: `users list as a manager shows - for users the manager cannot manage` — `/api/me` → `{ user: { role: "manager" } }`; users `owner` (admin), `web` (reader), `ed` (editor); keys: one active of `ed` → lines `owner admin active - …`, `web reader active - …`, `ed editor active 1 …`; `--json` gives `activeKeys` `null`, `null`, `1`. The existing list test answers `/api/me` with admin and keeps its numbers.
  - `users.test.ts`: `users add --role manager is sent as is` (`POST /api/users` `{ name: "mia", role: "manager" }`).
  - `commands.test.ts`: `help names the manager` — `users add`'s `--role` help is `admin | manager | editor | contributor | reader`; `users set-role` description `Change a user's role (admin | manager | editor | contributor | reader)`; `users` description `Manage users and their roles (manager or admin; a manager manages managers, editors and contributors)`; `keys` description `Manage API keys (manager or admin). One user may have many keys`; `users list` description `List users: name, role, state, number of active keys ("-" when you cannot manage the user), created`; the `media replace`, `media restore` and `media update` descriptions say `(editor, manager or admin` where they said `(editor or admin`.
- [ ] **Step 2: Run** `npm run build && npx vitest run cli/test/users.test.ts cli/test/commands.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; the human table prints `-` for null.
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: CLI users and keys for managers; users list shows - for users out of reach`

### Task 7: Reference, README and CHANGELOG

**Files:**
- Modify: `docs/reference.md`, `README.md`, `CHANGELOG.md`

**Interfaces:**
- Consumes: every name, text and number from Tasks 1–6.

- [ ] **Step 1: Write**
  - Reference, "Users and roles": five roles in the spec's order; the role table gains a manager column (as editor, plus "Empty the trash" and "List users"; "Add a user; change a user's role; remove a user; create, list and revoke keys; invite" → manager: managers, editors and contributors, only to those roles); the manager rules (target and requested role; readers are service accounts out of reach; may act on themselves; no last-manager guard; cannot restore a removed admin or reader; `keys list` shows only the keys they may manage; `users list` shows everyone, `-` in the key column); the hint texts quoted with manager; onboarding mentions `--role manager` and MCP `invite_user`; `--invite` works for contributor, editor, manager and admin.
  - Reference, new subsection **"From build to handover"** (spec, Docs): the production company deploys (it is `u_owner`, admin), builds, at delivery adds the client's top person as `manager` and sends the invite; from then on the manager adds and removes the client's people from their AI ("invite Tanaka-san as an editor and email her the invite"), hands the manager role to a successor and empties the trash when they choose; the production company keeps admin for structure.
  - Reference, Trash: drop the site-name bullets; emptying takes no confirmation (manager or admin): the trash is the undo. Media "Roles" line: emptying the trash is manager or admin. CLI table row `trash list | restore <id> | empty`: `empty` deletes everything in the trash for good (manager or admin). HTTP: `DELETE /api/trash` (manager or admin; no `confirm`); "Users and keys" heading `(manager or admin; a manager only for managers, editors and contributors)` and `GET /api/keys` for a manager. Security notes: emptying the trash (manager or admin) asks for no confirmation; every other delete goes to the trash.
  - Reference, MCP: intro role list; table rows `editor, manager, admin`; a People row `list_users`, `invite_user`, `update_user`, `remove_user` | manager, admin; `empty_trash` | manager, admin; the "There are no tools for users and keys…" paragraph becomes: people tools exist for managers and admins (the core's role checks and `destructiveHint`); key listing, single-key revoking and the rebuild webhook stay CLI/HTTP; `empty_trash` takes no confirmation. OAuth: paste a contributor, editor, manager or admin key.
  - Reference, every other role list where a manager qualifies (drafts, revisions, replace, alt text, usage, list parameters, URL import, `/api/me` roles).
  - Reference, "Schema version": this release `9`; versions `3` to `8` upgrade in place (made by femtocms 0.6.x to 0.16.x); version 9 adds the manager role (the users table is rebuilt; keys keep working).
  - README: the role list names `manager`, and one sentence that a manager also adds and removes people and empties the trash.
  - CHANGELOG `## Unreleased`: **Added** — the `manager` role; MCP `list_users`, `invite_user` (returns the same handover text as `keys create --invite`), `update_user`, `remove_user`; managers empty the trash. **Changed** — `trash empty`, MCP `empty_trash`, `DELETE /api/trash` and `POST /api/reset` need no confirmation: scripts passing `--confirm` to `trash empty` must drop it (the CLI now refuses the unknown option), a `confirm` sent to the API is ignored; role lists in messages name manager; the handover's editor line no longer mentions users and keys. **Removed** — the `confirmation_required` error code. Schema version `9` (`0007_v9.sql`) rebuilds the users table once (one row per user); an export holding a manager cannot be imported by femtocms 0.16 or older.
- [ ] **Step 2: Verify** `grep -n "four fixed roles\|site name\*\* as confirmation\|confirm=<site>\|There are no tools for users and keys\|takes \`--confirm <site name>\`\|requires the site name as \`confirm\`\|this release: \`8\`\|editor or admin\|contributor, editor or admin\|contributor, editor and admin" docs/reference.md README.md` — Expected: no output. Then the gate `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: PASS.
- [ ] **Step 3: Commit** `docs: manager role, people on MCP, from build to handover, trash without confirmation, schema 9`

---

## Acceptance (controller)

Not a plan task. Run after the final review, on throwaway Cloudflare resources only: Workers `femtocms-accept017-up` and `femtocms-accept017-old` (D1 and R2 then get the `femtocms-` prefix), and a bare D1 database `femtocms-accept017-fk`. Destroy all of them at the end; `femtocms-site` and `daiwa-cms` are not touched. "Branch CLI" = `node dist/cli/index.js` after `npm run build` on the branch.

1. **Upgrade 0.16.0 → branch.** In an empty folder, `npx femtocms@0.16.0 deploy --name femtocms-accept017-up`. With the 0.16 CLI: `users add ed --role editor`, `users add web --role reader`, `users add gone --role contributor`, `keys create ed --label t`, `keys create web`, `keys create gone`, `users remove gone --yes`; if feasible, an OAuth child key of the owner (the `/oauth/authorize` + `/oauth/token` flow by curl, as `oauth.test.ts` does). Record `SELECT rowid, * FROM users ORDER BY rowid` and `SELECT * FROM keys ORDER BY id` (`cf d1 raw`). Branch CLI `--profile femtocms-accept017-up upgrade`: schema `9`; both selects equal; `users`' `sqlite_master.sql` has `manager`, `keys`' still `REFERENCES users(id)`; `PRAGMA foreign_key_check` returns nothing; `INSERT INTO keys (id, user_id, hash, prefix, created_at) VALUES ('k_x', 'u_nobody', 'h', 'p', 'now')` fails with `FOREIGN KEY`; the owner's, ed's, web's and the child key answer `GET /api/me` with their roles; gone's key is 401.
2. **Failed migration leaves the old table.** `cf d1 create femtocms-accept017-fk`; apply a copy of 0.16.0's migrations (0001–0006) with `cf d1 migrations apply`; insert an owner and a key. Apply a migrations folder whose `0007_v9.sql` ends with `INSERT INTO no_such_table VALUES (1);`: it fails; `users`' sql has no `manager`, rows and keys unchanged, `d1_migrations` has no `0007_v9.sql`, schema `8`. Then apply the real folder: succeeds, schema `9`. If D1 applied the failing file partly, stop: the migration needs the ledger's fallback and an atomic-apply strategy. Delete the database.
3. **Manager over HTTP.** Owner: `users add mia --role manager`; `keys create mia --invite` prints the manager line. With mia's key (curl): `POST /api/users {name:"tanaka",role:"editor"}` 201; `POST /api/users/tanaka/keys` 201 (twice: two keys); `PATCH /api/users/tanaka {role:"manager"}` 200; `PATCH /api/users/owner {name:"x"}` 403 with `Only an admin can change an admin. Ask the site's administrator.`; `POST /api/users {name:"x",role:"admin"}` 403; `DELETE /api/users/web` 403; `GET /api/keys` lists only mia's, ed's and tanaka's keys; `DELETE /api/keys/<owner key id>` 403. Create and trash an entry, then `DELETE /api/trash` with no query → 200 `{ deleted: 1 }`.
4. **Manager over MCP** (curl JSON-RPC to `/mcp` with mia's key, or an MCP inspector): `initialize` instructions start `You are connected as "mia" (manager)`; `tools/list` has `invite_user`, `list_users`, `update_user`, `remove_user`, `empty_trash` and no `create_collection`; `invite_user {user:"suzuki", website:"https://example.com"}` → a message whose key lists the editor's tools; `invite_user {user:"suzuki"}` → a new key, role still editor; `invite_user {user:"suzuki", role:"manager"}` → `conflict`; `update_user {user:"suzuki", role:"manager"}` → manager; `update_user {user:"owner", role:"editor"}` and `invite_user {user:"web"}` and `invite_user {user:"newsvc", role:"reader"}` → `forbidden`; trash an entry, `empty_trash {}` → deleted; `remove_user {user:"suzuki"}` → suzuki's keys 401.
5. **CLI as manager.** `femtocms login` with mia's key (profile `accept017-mia`): `users list` shows `-` for `owner` and `web`; `trash empty` deletes with no prompt; `trash empty --confirm x` stops with the unknown-option error.
6. **Destroy an older site with the new CLI.** `npx femtocms@0.16.0 deploy --name femtocms-accept017-old`, add an entry and upload one media file, then branch CLI `--profile femtocms-accept017-old destroy --confirm femtocms-accept017-old`: succeeds (the 0.16 Worker accepted `confirm`); `cf d1 list` and `cf r2 buckets list` show nothing for it.
7. Branch CLI `--profile femtocms-accept017-up destroy --confirm femtocms-accept017-up`; `femtocms logout --name accept017-mia`; confirm no `accept017` Worker, D1 or bucket remains.
