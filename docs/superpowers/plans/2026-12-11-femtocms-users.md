# femtocms 0.4.0: users and keys — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace name-keyed API keys and the five-permission model with a `users` table that has four fixed roles, plus keys that belong to users. Squash the schema into a single file guarded by a schema version, and remove the 0.1.0 leftovers and `invite`.

**Architecture:**
- **Identity.** The Worker resolves a bearer key to a user (`ctx.user`). Every rights check is a role check in `access.ts`. Authorship columns store user ids, and the presenters resolve them to current names.
- **Shared code.** Pure shared modules (`roles.ts`, `schema.ts`, `key-format.ts`) are imported by both the Worker and the CLI.
- **CLI.** The CLI gains `users …`, a reshaped `keys …` and a schema check in `dev`/`deploy`/`upgrade`.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, D1 (SQLite), R2, MCP SDK (zod), commander, vitest (`@cloudflare/vitest-pool-workers` for `worker/test`).

**Spec:** `docs/superpowers/specs/2026-12-11-femtocms-users-design.md`. It is binding: where this plan is silent, the spec decides.

## Global Constraints

- Version `0.4.0`. No compatibility code anywhere: no migration from 0.3.x data, no reading of `api_keys` and no old key prefixes in the Worker.
- **Roles:** exactly `admin`, `editor`, `contributor` and `reader`. The role-to-rights table is spec §4.2, verbatim. No per-key permissions, and no `--allow`/`--deny`.
- **Owner:** id `u_owner`, initial name `owner`. It is always `admin` and never removed, and its last active key cannot be revoked.
- **Key format:** `fcms_` + 32 characters from `[0-9a-zA-Z]`. `KEY_RE = /^fcms_[0-9a-zA-Z]{32}$/`. Store only the SHA-256 and the first 16 characters.
- **User ids:** `newId("u")` (`u_` + 12 characters). The `m_` prefix stays media's.
- **User names:** trimmed, 1–100 characters, no control characters (today's key-name rules), unique case-insensitively (`COLLATE NOCASE`).
- **Reserved collection names:** add `users` and `me`.
- **Schema:** `settings.schema_version = '1'`, and the code constant `SCHEMA_VERSION = 1`. One migration file, `worker/migrations/0001_init.sql`.
- **Text:** all code, comments, test names, CLI output, docs and errors are in English. Errors keep the existing `FemtoError` shape with a `hint` that says what to do next.
- **No new dependencies.**
- **Commits:** every commit message ends with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- **Binding rule:** a reader or contributor can never change what the public site shows, by any path.

## Review Focus

1. **Case-insensitive names** in every place a user is named: `:user` in HTTP, the MCP `user` argument, CLI arguments, add, rename, and import clash checks. `Hana` must find `hana`. → Task 1 (core), Task 2 (HTTP), Task 6 (CLI).
2. **Renaming to a case variant.** Renaming `hana` to `Hana` succeeds. Renaming to a case variant of another user's name is a `conflict`. → Task 1.
3. **`--replace` on the owner** leaves exactly the new key active. The owner's last-key guard must not block it, and it must never leave the owner with zero keys. → Task 1.
4. **Noisy `cf` output.** When `cf` prints warnings or banners around its JSON while the schema version is read, the check still decides correctly. Unparseable output stops with the command's output and does not count as "new database". → Task 7.
5. **`dev --reset` with a local server already running** for the folder: it refuses and says to stop the running server first. It must not delete state from under a live wrangler. → Task 7.

---

## File map

| File | Change |
|---|---|
| `worker/migrations/0001_init.sql` | Rewritten as the whole schema (spec §4.1). Delete `0002_member_keys.sql` and `0003_entry_revisions.sql` |
| `worker/src/core/roles.ts` | **New**, pure: role types, role predicates, `OWNER_ID` |
| `worker/src/core/schema.ts` | **New**, pure: `SCHEMA_VERSION`, `schemaState` |
| `worker/src/core/users.ts` | **New**: user CRUD, lookup and name resolution |
| `worker/src/core/keys.ts` | Rewritten: keys belong to users; caller resolution |
| `worker/src/core/key-format.ts` | Single prefix, new `bootstrapSql`, `checkUserName` |
| `worker/src/core/context.ts`, `access.ts`, `types.ts`, `ids.ts` | `ctx.user`, role checks, `Role` from roles.ts, the `u` prefix and reserved names |
| `worker/src/core/entries.ts`, `trash.ts`, `revisions.ts`, `present.ts`, `transfer.ts`, `preview.ts`, `media.ts`, `query.ts`, `collections.ts` | Store user ids, present names, `assertStaff` |
| `worker/src/http/auth.ts`, `routes.ts` | Caller resolution; users/keys/me routes |
| `worker/src/core/openapi.ts`, `openapi-common.ts` | Roles instead of key kinds; new paths |
| `worker/src/mcp/server.ts` | Role tool sets, three instruction texts, user/key tools |
| `worker/src/core/permissions.ts` | **Deleted** (Task 4) |
| `cli/src/commands/users.ts` | **New**: `users …` |
| `cli/src/commands/handover.ts` | **New**: the handover message (moved from invite.ts) |
| `cli/src/commands/admin.ts` | `keys …` reshaped, `login` via `/api/me`, export privacy notice |
| `cli/src/commands/invite.ts`, `cli/test/invite.test.ts` | **Deleted** |
| `cli/src/deploy/schema-check.ts` | **New**: read the schema state through `cf`, and the rebuild procedure text |
| `cli/src/commands/deploy.ts`, `deploy-local.ts`, `cli/src/deploy/local.ts`, `site-config.ts`, `cli/src/config.ts` | Bootstrap by id, owner-key checks, `dev --reset`, schema check, `init` and `sitesDir` removed |
| `README.md`, `docs/reference.md`, `package.json`, `package-lock.json` | Docs and the version |

## Red window

Identity crosses every layer, so Tasks 1–4 leave some test files red. Each task lists the files it must leave green.
- From Task 4 on, all of `worker/test` is green, and `npm run typecheck` is clean for the worker.
- From Task 7 on, everything is green.
- A task never deletes a module that a later task's still-red file imports at runtime. In particular, `permissions.ts` survives until Task 4.

---

### Task 1: Schema, roles, users and keys in the Worker core

**Files:**
- Rewrite: `worker/migrations/0001_init.sql`. Delete `worker/migrations/0002_member_keys.sql` and `0003_entry_revisions.sql`.
- Create: `worker/src/core/roles.ts`, `worker/src/core/schema.ts`, `worker/src/core/users.ts`, `worker/test/fixtures/users.ts`, `worker/test/users.test.ts`
- Modify:
  - `worker/src/core/key-format.ts`, `keys.ts`, `context.ts`, `access.ts`, `types.ts`, `ids.ts`
  - `entries.ts`, `trash.ts`, `revisions.ts`, `present.ts`, `transfer.ts` (only `by`), `preview.ts`, `media.ts`, `query.ts`, `collections.ts`
  - `worker/src/http/auth.ts`
- Tests:
  - rewrite `worker/test/migrations.test.ts`, `keys.test.ts`, `access.test.ts`;
  - update the context construction in `entries`, `trash`, `revisions`, `present`, `query`, `preview`, `media`, `collections`, `cache` and `transfer`;
  - update `worker/test/setup.ts`.

**Interfaces (produces):**
- `roles.ts`:
  - `type UserRole = "admin" | "editor" | "contributor" | "reader"`
  - `const USER_ROLES: readonly UserRole[]`
  - `type Role = UserRole | "public"`
  - `const OWNER_ID = "u_owner"`
  - `isStaff(role: Role): boolean`: true for contributor, editor and admin. These roles may use `/mcp` and see drafts.
  - `canSeeDrafts(role: Role): boolean`: the same set as `isStaff`. Keep the name for the read paths.
  - `canPublish(role: Role): boolean`: true for editor and admin.
- `schema.ts`:
  - `const SCHEMA_VERSION = 1`
  - `type SchemaState = "new" | "current" | "mismatch"`
  - `schemaState(probe: { tables: string[]; version: string | null }): SchemaState`. The result is `"new"` when `tables` has no `entries`, `"current"` when `version === String(SCHEMA_VERSION)`, and `"mismatch"` otherwise.
- `key-format.ts`:
  - `KEY_RE`, `generateKey(): string`
  - `USER_NAME_MAX = 100`
  - `checkUserName(name: unknown): { ok: true; name: string } | { ok: false; message: string }`, renamed from `checkKeyName`
  - `bootstrapSql(plainKey: string, nowIso: string): Promise<string>`
- `context.ts`:
  - `interface CallerUser { id: string; name: string; role: UserRole }`
  - `Ctx.user: CallerUser | null`, which replaces `Ctx.key`
  - `createCtx(env, origin, role: Role, user?: { id: string; name: string }): Ctx`. It sets `ctx.user = { ...user, role }` when `user` is given and `role` is not public.
  - `requireRole(ctx, role: "admin" | "reader")`. Its levels are public 0; reader, contributor and editor 1; admin 2. The non-admin hint is "Ask an admin to do this."
- `access.ts`:
  - `assertStaff(ctx)`, renamed from `assertMember` at every call site
  - `assertCanCreate(ctx, status)`, `assertCanEdit(ctx, entry: { status; createdBy: string | null })`, `assertCanPublish(ctx)`, `assertCanTrash(ctx, entry)`, `assertCanUploadMedia(ctx)`. Each implements spec §4.2 by role. "Own" means `createdBy === ctx.user.id`.
  - `canSeeDrafts` is re-exported from roles.ts.
- `users.ts`:
  - `interface UserInfo { id: string; name: string; role: UserRole; createdAt: string; removedAt: string | null }`
  - `getMe(ctx): { user: { id; name; role } }`. It throws `unauthorized` for public callers.
  - `listUsers(ctx): Promise<UserInfo[]>`, newest first, removed users included
  - `addUser(ctx, input: { name: unknown; role: unknown }): Promise<{ user: UserInfo; restored: boolean }>`
  - `updateUser(ctx, ref: string, patch: { name?: unknown; role?: unknown }): Promise<UserInfo>`
  - `removeUser(ctx, ref: string): Promise<UserInfo>`. It is idempotent, and it sets `removed_at` and revokes the user's keys in one batch.
  - `findUser(ctx, ref: string): Promise<UserInfo | null>`. It tries the id first, then the name (NOCASE). Removed users are included.
  - `userNames(ctx, ids: (string | null | undefined)[]): Promise<Map<string, string>>`
  - Every function except `getMe` is admin-only.
- `keys.ts`:
  - `interface KeyInfo { id; user: { id; name }; prefix; createdAt; lastUsedAt: string | null; revokedAt: string | null }`
  - `createKey(ctx, userRef: string, opts?: { replace?: boolean }): Promise<{ key: string; info: KeyInfo }>`
  - `listKeys(ctx, userRef?: string): Promise<KeyInfo[]>`
  - `revokeKey(ctx, id: string): Promise<KeyInfo>`
  - `resolveCaller(env, authorization: string | null, waitUntil?): Promise<{ role: Role; user: { id; name } | null }>`, which replaces `resolveKey`. It is used by `auth.ts`.
- Test fixture `worker/test/fixtures/users.ts`:
  - `seedUser(id: string, name: string, role: UserRole): Promise<void>`
  - `userCtx(role: UserRole, id: string, name: string): Ctx`

**Rules the tests pin:**
- **The bootstrap SQL** is one string of two statements. The user insert is a plain `INSERT … SELECT … WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = 'u_owner')`, so a name clash with another `owner` raises a UNIQUE error instead of being ignored. The key insert is `INSERT OR IGNORE` on the hash. The plaintext key never appears in the SQL.
- **`addUser`:**
  - an active name gives `conflict`, with the hint "users set-role";
  - a removed name revives the user: it clears `removed_at`, sets the role and returns `restored: true`;
  - a new name inserts the user with `newId("u")`.
- **`updateUser`:**
  - changing the owner's role gives `conflict`;
  - a rename to another user's name in any case gives `conflict`;
  - a rename to a case variant of the user's own name is allowed.
- **`removeUser`:** removing the owner gives `conflict`.
- **`createKey`:**
  - an unknown or removed user gives `not_found`, with the hint `Run users add <name> --role ... first` (the CLI wording; the MCP wording is set in Task 4);
  - with `replace`, the new key is inserted and the user's other active keys are revoked in the same `db.batch`.
- **`revokeKey`:** revoking the owner's last active key gives `conflict`, through one conditional UPDATE of the form `… AND (user_id != 'u_owner' OR EXISTS (SELECT 1 FROM keys WHERE user_id = 'u_owner' AND revoked_at IS NULL AND id != ?))`.
- **`resolveCaller`:** a key resolves only when `keys.revoked_at IS NULL AND users.removed_at IS NULL`. Otherwise it throws `unauthorized`, with the same message for every failure.
- **Writes** store `ctx.user?.id ?? null` in `created_by`, `updated_by` and the revision columns.
- **Presenters** show `createdBy`, `updatedBy`, `authoredBy` and `replacedBy` as `userNames()` results, or null for an unknown id. Only `canSeeDrafts` roles see them, as before.

- [ ] **Step 1: Write the failing tests**

`worker/test/migrations.test.ts` (rewritten):
```ts
it("0001 creates users, keys and schema_version 1, and no api_keys", …)       // sqlite_master; settings value '1'
it("bootstrap twice keeps one owner and one key", …)                          // users count 1 (id u_owner, role admin); keys count 1
it("bootstrap fails when another user is already named owner", …)             // insert u_x named 'Owner'; exec(bootstrapSql) rejects /UNIQUE/
it("bootstrap SQL never contains the plaintext key", …)
```
`worker/test/users.test.ts`:
```ts
it("addUser creates, then a second add of the same name (any case) is a conflict with a set-role hint", …)
it("removeUser revokes every key in one batch; the keys get unauthorized; history keeps the name", …)
it("addUser with a removed user's name restores it with the new role and restored: true; old keys stay revoked", …)
it("the owner cannot be demoted or removed", …)                               // code conflict
it("rename to a case variant of the own name is allowed; to another user's name in any case is a conflict", …)
it("findUser accepts an id or a name in any case", …)
it("getMe returns id, name and role for every role; public gets unauthorized", …)
```
`worker/test/keys.test.ts` (rewritten):
```ts
it("createKey returns a fcms_ key once and stores only hash and prefix", …)   // KEY_RE matches; row has no plaintext
it("createKey for an unknown or removed user is not_found and creates no user", …)
it("replace revokes the user's other keys in the same batch", …)
it("replace on the owner leaves exactly the new key active", …)               // Review Focus 3
it("the owner's last active key cannot be revoked; two concurrent revokes of its last two keys cannot both succeed", …)
it("resolveCaller: valid key → role and user; revoked key, removed user, malformed or unknown → unauthorized", …)
```
`worker/test/access.test.ts` (rewritten as a role × operation table): the expected outcome for every row of spec §4.2, across admin, editor, contributor, reader and public. The rows are: create draft, create published, edit own, other and NULL drafts, edit published, publish, trash own and other drafts, trash published, upload media.

In `entries.test.ts`, add a test showing that a contributor edits their draft with a second key and after a rename, and that `createdBy` shows the new name.

- [ ] **Step 2: Run the tests and confirm they fail**

Run `npx vitest run worker/test/migrations.test.ts worker/test/users.test.ts worker/test/keys.test.ts worker/test/access.test.ts`. They should FAIL, because the modules and tables do not exist yet.

- [ ] **Step 3: Implement the schema, the pure modules, users.ts, keys.ts, context and auth, as specified by the Interfaces above**

Then update every `ctx.key` use to `ctx.user`, rename `assertMember` to `assertStaff`, and switch the presenters to `userNames()`.

In `setup.ts`, wipe these tables: `["entry_revisions", "entries", "media", "keys", "users", "settings", "collections"]`.

Do the `assertMember` → `assertStaff` and `resolveKey` → `resolveCaller` renames at **every** call site, `server.ts` and `routes.ts` included, so every module still links. Keep `permissions.ts` so that `server.ts` still imports it. The behaviour of the old key routes and the MCP tools stays red until Tasks 2–4.

- [ ] **Step 4: Run the tests and confirm they pass**

Run `npx vitest run worker/test --exclude worker/test/http.test.ts --exclude worker/test/mcp.test.ts --exclude worker/test/openapi.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**: `feat(worker): users and keys with four roles; single schema with schema_version`

---

### Task 2: HTTP routes for users, keys and me

**Files:**
- Modify: `worker/src/http/routes.ts`, `worker/src/core/ids.ts` (reserved names `users` and `me`)
- Test: `worker/test/http.test.ts`

**Interfaces (consumes):** the Task 1 `users.ts` and `keys.ts` functions. Routes are thin wrappers, as today.

**Routes** (spec §4.6, exact):
- `GET /api/me`
- `GET` and `POST /api/users`
- `PATCH` and `DELETE /api/users/:user`
- `GET /api/keys[?user=]`
- `POST /api/users/:user/keys` with body `{ replace?: boolean }`
- `DELETE /api/keys/:id`
- Remove `POST /api/keys`.

- [ ] **Step 1: Write the failing tests** in `http.test.ts`:
```ts
it("GET /api/me returns the caller for every role and 401 without a key", …)
it("users CRUD is admin-only: editor, contributor and reader get 403 on every /api/users and /api/keys route", …)
it("POST /api/users returns { user, restored }; a removed name gives restored: true", …)
it("PATCH /api/users/Hana finds hana (case-insensitive ref)", …)                // Review Focus 1
it("POST /api/users/:user/keys with replace revokes the others; an unknown user is 404 with the users add hint", …)
it("users and me are reserved collection names", …)
it("a contributor or reader cannot change the public site over HTTP", …)      // spec §7 list: publish, unpublish, create as published,
                                                                              // edit published, trash/restore published, revision restore onto
                                                                              // published, PUT existing single, delete media → all 403
```

- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/http.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the routes and the reserved names.**
- [ ] **Step 4: Run them and confirm they pass.** Run `npx vitest run worker/test/http.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(http): /api/me, /api/users and user keys`

---

### Task 3: OpenAPI

**Files:**
- Modify: `worker/src/core/openapi.ts`, `openapi-common.ts`
- Test: `worker/test/openapi.test.ts`

**Content:**
- The info and security scheme text describe the four roles and the owner. The `fcms_member_` and permission wording goes away.
- Document every Task 2 path with its schema: `User` `{ id, name, role(enum of 4), createdAt, removedAt }` and `Key` `{ id, user{id,name}, prefix, createdAt, lastUsedAt, revokedAt }`.
- Each operation's description names the roles that may call it, as in spec §4.2.

- [ ] **Step 1: Write the failing tests.** Change `openapi.test.ts`:
```ts
it("info and the bearer scheme describe the four roles and never mention fcms_member_ or permissions", …)
it("documents /api/me, /api/users, /api/users/{user}, /api/users/{user}/keys, /api/keys, /api/keys/{id}", …)
it("role wording: entry writes name contributor/editor/admin; users and keys say admin only; revisions list names contributor", …)
```
Keep the existing structure test, which checks that every `$ref` resolves and every path parameter is declared.

- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/openapi.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Run them and confirm they pass.** Run `npx vitest run worker/test/openapi.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(openapi): roles and user/key paths`

---

### Task 4: MCP by role; delete the permission model

**Files:**
- Modify: `worker/src/mcp/server.ts`
- Delete: `worker/src/core/permissions.ts`, along with every import of `Permission`, `PRESETS` or `keyKind` left in `worker/src`.
- Test: `worker/test/mcp.test.ts`

**Rules:**
- `/mcp` is for `isStaff` roles only. Readers get 403, as today's read keys do.
- **Tool sets by role**, the same core checks inside:
  - contributor gets every staff tool except publish/unpublish, the collection writes, `delete_media`, `delete_permanently`, `empty_trash`, the user/key tools and export/import/reset;
  - editor adds `publish_entry` and `unpublish_entry`;
  - admin gets everything.
  - `create_entry`'s `status` field exists only when `canPublish(role)`.
- **Instructions:** three fixed texts (contributor, editor, admin), keeping the 0.3.0 workflow wording. The first line is exactly `You are connected as "<name>" (<role>) on "<site>".`
- **Admin tools** (replacing `create_key`, `list_keys`, `revoke_key`):
  - `list_users`
  - `add_user(name, role)`
  - `update_user(user, name?, role?)`
  - `remove_user(user)` with `destructiveHint`
  - `list_keys(user?)`
  - `create_key(user, replace?)`, whose description says to hand the key to the human now
  - `revoke_key(id)` with `destructiveHint`
  - In `create_key`'s not-found error, the hint becomes "Call add_user first."
  - No tool returns a handover message.

- [ ] **Step 1: Write the failing tests** in `mcp.test.ts`:
```ts
it("tool lists per role are exact: contributor, editor, admin (sorted arrays compared with toEqual)", …)
it("reader gets 403 on /mcp", …)
it("instructions start with: You are connected as \"hanako\" (contributor) on \"<site>\".", …)
it("contributor's create_entry has no status field; editor's has draft|published", …)
it("add_user then create_key returns a fcms_ key; create_key for an unknown user hints add_user", …)
it("remove_user and revoke_key carry destructiveHint", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/mcp.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes, and delete `permissions.ts`.**
- [ ] **Step 4: Verify.** Run `npx vitest run worker/test` and `npx tsc -p worker --noEmit` (or the worker part of `npm run typecheck`). Expected: all PASS and no type errors.
- [ ] **Step 5: Commit**: `feat(mcp): tools and instructions by role; remove the permission model`

---

### Task 5: Export and import carry users, keys and authorship

**Files:**
- Modify: `worker/src/core/transfer.ts`, plus the `ExportData` docs in `openapi-common.ts` if the export schema is described there.
- Test: `worker/test/transfer.test.ts`

**Interfaces:**
- `ExportData` keeps `format: "femtocms-export", version: 1`, and gains these optional fields:
  - `users?: { id; name; role; createdAt; removedAt }[]`
  - `keys?: { id; userId; hash; prefix; createdAt; revokedAt }[]`
  - each entry gains `createdBy?: string | null`, `updatedBy?: string | null` (user ids) and `reviewRequested?: boolean`.
- Export always writes all of these fields.
- **Import** (admin-only, all-or-nothing, as today):
  - validate first;
  - upsert users by id, with the owner forced to `role = 'admin', removed_at = NULL`;
  - insert keys with `INSERT OR IGNORE` (an existing id or hash is skipped);
  - entries use the file's `createdBy`/`updatedBy` when present. Otherwise, as today, `created_by` is NULL and `updated_by` is the importer's id. `review_requested_at` is set from `reviewRequested`.
- **Validation errors** (`validation_failed`, one issue each):
  - a file user whose name (NOCASE) belongs to a different id on the target. The message names both ids.
  - a key whose `userId` is in neither the file nor the target.

- [ ] **Step 1: Write the failing tests:**
```ts
it("export → import into an empty site keeps users, keys, createdBy/updatedBy and review flags; an exported key authenticates on the target", …)
it("a key whose id or hash already exists is skipped and never changes owner", …)
it("the owner stays admin and active even if the file demotes or removes it", …)
it("a user name that belongs to another id on the target is a validation error naming both, and nothing is written", …)
it("a key with an unknown userId is a validation error", …)
it("a 0.3.x export without users/keys/authorship imports as content only", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/transfer.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes.** Keep the statement count per batch bounded, in the same way as the existing chunked revision copy.
- [ ] **Step 4: Run all worker tests and confirm they pass.** Run `npx vitest run worker/test`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(transfer): export and import users, keys and authorship`

---

### Task 6: CLI `users`, `keys`, `login`, the handover message and the export notice

**Files:**
- Create: `cli/src/commands/users.ts`, `cli/src/commands/handover.ts`, `cli/test/users.test.ts`, `cli/test/handover.test.ts`
- Modify: `cli/src/commands/admin.ts` (`keys`, `login`, `exportCmd`), `cli/src/index.ts` (register users; drop invite)
- Delete: `cli/src/commands/invite.ts`, `cli/test/invite.test.ts`
- Test: `cli/test/commands.test.ts` (keys) and `cli/test/admin.test.ts` (login)

**Interfaces:**
- `users.ts`:
  - `usersList(client)`, `usersAdd(client, name, role)`, `usersSetRole(client, name, role)`, `usersRename(client, name, newName)`
  - `usersRemove(client, name, opts: ConfirmOpts & { yes?: boolean })`
  - They map to Task 2's routes. `users add` prints `Added hanako (contributor)` or `Restored hanako (contributor)`, and never prints a key.
  - The `users list` columns are: name, role, state (`active` or `removed`), active keys, created.
- `admin.ts`:
  - `keysCreate(client, user, opts: { invite?: boolean; replace?: boolean })`
  - `keysList(client, user?)`, with columns id, user, prefix, created, last used and state
  - `keysRevoke` is unchanged.
- `handover.ts`:
  - `handoverMessage(input: { siteName; url; key; role: "contributor" | "editor" | "admin"; collections })`. It is the 0.3.0 invite text with the can/cannot lines and the workflow taken from the role.
  - `keys create --invite` reads `GET /` and `GET /api/collections` before it creates the key, so a failed read leaves no unused key. It looks the user's role up with `GET /api/users/:user` via `usersList`, or uses the role in the key info.
  - For a reader, `--invite` is an error before any key is created, with the hint "Use this key on a server and read through the HTTP API."
  - It warns on stderr for a local URL, as invite does. `--json` prints `{ key, info, message }`.
- `login`:
  - It verifies with `GET /api/me` and accepts any role.
  - It prints `Logged in as <name> (<role>)`.
  - The `--key` description is "API key (fcms_...)".
- `exportCmd`:
  - After writing, it prints one stderr line: `This export contains user names, roles and key hashes. Keep it private.`

- [ ] **Step 1: Write the failing tests:**
```ts
// users.test.ts
it("users add prints Added …, or Restored … when the server returns restored: true", …)
it("users remove needs --yes without a terminal and sends DELETE after confirmation", …)
it("users set-role/rename send PATCH with the given name in any case", …)          // Review Focus 1
// commands.test.ts
it("keys create <user> posts to /api/users/<user>/keys; --replace sends replace: true", …)
it("keys create for an unknown user shows the users add hint and creates nothing", …)
// handover.test.ts (ported from invite.test.ts)
it("contributor, editor and admin messages contain only the new key and the right can/cannot lines and steps", …)
it("--invite for a reader fails before any POST", …)
it("a failed GET / leaves no key behind", …)
// admin.test.ts
it("login accepts a contributor key via /api/me and prints Logged in as hanako (contributor)", …)
it("export prints the privacy notice on stderr", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run cli/test/users.test.ts cli/test/handover.test.ts cli/test/commands.test.ts cli/test/admin.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes, and delete invite.**
- [ ] **Step 4: Run them and confirm they pass.** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(cli): users and keys commands, handover message, login by /api/me`

---

### Task 7: The schema check, `dev --reset` and the rebuild procedure

**Files:**
- Create: `cli/src/deploy/schema-check.ts`, `cli/test/schema-check.test.ts`
- Modify: `cli/src/commands/deploy.ts` (`runDev`, `runUpgrade`, the `dev` command's `--reset` option), `cli/src/commands/deploy-local.ts` (`runDeploy`)
- Test: `cli/test/deploy.test.ts`, `cli/test/local.test.ts`

**Interfaces:**
- `readSchemaState(run: Runner, d1Id: string, where: { local: string[] } | "remote"): Promise<SchemaState>`. With `local`, `where` holds the `--local --persist-to <dir>` arguments.
  - It runs two read-only `cf d1 raw … --json` (or equivalent) queries: one for the table names from `sqlite_master`, then `schema_version` if `settings` exists.
  - It finds the JSON in the output even when other text surrounds it.
  - If it cannot parse the output, it throws an Error that includes `cf`'s output. It never returns `"new"` in that case.
  - The result goes through `schemaState()`.
- `rebuildProcedure(where: "local" | "production", names: { profile: string; folder: string }): string`. It returns the five steps of spec §4.9, with the real names filled in. For `"local"` it gives the short form: back up with `femtocms --local export` using the old version, then `femtocms dev --reset`.
- `assertSchemaCurrent(state: SchemaState, where, names): void`. It throws `Error(rebuildProcedure(...))` on `"mismatch"`.
- **Where the check runs:**
  - `runDev`: before `migrations apply`.
  - `runDeploy`: the local database, before `provision` makes any `cf` call; then production, before `applyMigrations`.
  - `runUpgrade`: production, before `applyMigrations`.
- **`dev --reset`:**
  - It refuses with "A local server is running for this folder (port N). Stop it first." when the port answers `GET /` with a femtocms response.
  - Otherwise it deletes `stateDir(dir)` and keeps `local.json`'s `port`, `production` and `key`, but drops `transferredAt`.
  - Then it continues as a normal `dev`.

- [ ] **Step 1: Write the failing tests:**
```ts
// schema-check.test.ts
it("schemaState: no entries → new; version '1' → current; entries without schema_version → mismatch; '2' → mismatch", …)
it("readSchemaState finds the JSON when cf prints warnings before and after it", …)          // Review Focus 4
it("readSchemaState throws with cf's output when it cannot parse, and never reports new", …)
it("rebuildProcedure(production) lists export, destroy, dev --reset, --local import, deploy with the profile filled in", …)
// deploy.test.ts
it("dev stops on a 0.3.x local database before applying migrations, printing the local procedure", …)
it("deploy with an outdated local database stops before any Cloudflare call", …)              // fake cf records zero remote calls
it("deploy stops on an outdated production database before applying migrations", …)
it("upgrade refuses a 0.3.x production database and applies nothing", …)
it("dev --reset keeps port, production and key, clears transferredAt and deletes the state folder", …)
it("dev --reset refuses while a femtocms server answers on the port", …)                       // Review Focus 5
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run cli/test/schema-check.test.ts cli/test/deploy.test.ts cli/test/local.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Run them and confirm they pass.** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(cli): schema version check, dev --reset and the rebuild procedure`

---

### Task 8: Owner bootstrap in `dev` and `deploy`; remove `init` and the 0.1.0 leftovers

**Files:**
- Modify:
  - `cli/src/commands/deploy.ts`: `runDev`, `provision`, `savedKeyWorks`, `siteOf`, `profileNameOf`, `runDestroy`, and the registration
  - `cli/src/commands/deploy-local.ts`
  - `cli/src/deploy/site-config.ts`, to remove `sitesDir`
  - `cli/src/config.ts`, `cli/src/commands/admin.ts` (the `--confirm` hints) and `cli/src/commands/guide.ts`, if it mentions init or invite
- Test: `cli/test/deploy.test.ts`, `cli/test/config.test.ts`, `cli/test/guide.test.ts`

**Rules:**
- **`runDev`:**
  1. It runs `bootstrapSql(state.key, now)` (Task 1).
  2. It then reads `SELECT 1 FROM keys WHERE hash = ? AND user_id = 'u_owner' AND revoked_at IS NULL` through `cf d1 raw --local`.
  3. If no row comes back, it generates a new key, runs the bootstrap with it, rewrites `local.json`, and adds the summary line `Issued a new owner key (the saved one no longer works).`
- **`savedKeyWorks`:** it calls `GET /api/me`, and it is true only when `user.id === "u_owner"`. Otherwise `provision` issues and registers a new owner key and saves it to the profile.
- **Removals:**
  - `init`, `runInit`, `InitOpts`, `provision`'s `makeCurrent`, `sitesDir()`, `destroy`'s `rmSync` of the 0.1.0 sites directory, and the "0.1.0" comments.
  - Every "run femtocms init" message now says `femtocms dev`, then `femtocms deploy`. This applies to `siteOf`, `profileNameOf`, `config.ts:156`, `deploy-local.ts:241` and `admin.ts:62`/`184`.
- **`generateKey()`** takes no role.
- **The `destroy` confirmation** (spec decision 11a): the prompt text and the refusal shown without a terminal and without
  `--confirm` both contain these lines, with the real profile name. There is no automatic backup.
  - `This deletes the site and all its content (entries, media, users, keys).`
  - `` To keep the content, run `femtocms export --profile <name>` first. ``

- [ ] **Step 1: Write the failing tests:**
```ts
it("dev twice keeps one owner and one key (the fake cf sees the same hash both times)", …)
it("dev issues a new owner key and rewrites local.json when the saved key is not an active owner key", …)
it("deploy re-run: a saved key whose /api/me is u_owner is reused; a non-owner or dead key gets a new owner key saved to the profile", …)
it("the CLI has no init command, and no message mentions femtocms init", …)        // grep the built help, and assert on the error strings
it("destroy no longer touches the sites directory", …)
it("destroy without a terminal and without --confirm refuses, and the message contains `femtocms export --profile <name>`", …)
it("the destroy prompt text names entries, media, users and keys, and the export hint", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run cli/test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Verify.** Run `npm test` and `npm run typecheck`. Expected: all PASS and no errors.
- [ ] **Step 5: Commit**: `feat(cli): bootstrap the owner by id; remove init and 0.1.0 leftovers`

---

### Task 9: Docs and version 0.4.0

**Files:**
- Modify: `README.md`, `docs/reference.md`, `package.json`, `package-lock.json`
- Modify: `cli/test/deploy.test.ts`, the version test at about line 908

**Content:**
- **README:**
  - the Commands table has `users …` and `keys …`, and no `init` or `invite`;
  - the onboarding line is "`users add <name> --role contributor`, then `keys create <name> --invite`";
  - drop "create production directly with `npx femtocms init`";
  - replace "(a person runs these)" with the principle from spec §1 and §4.12: "Only the first Cloudflare sign-in (browser approval) and enabling R2 (payment method in the dashboard) need a person. deploy, upgrade and destroy may be run by an AI." Publishing still waits for the person's approval of the preview.
- **reference.md** (spec §4.12):
  - "Users and roles" replaces "Keys and permissions", with the §4.2 table, the WordPress differences and the owner rules;
  - the HTTP table lists the Task 2 routes;
  - the MCP tool list follows Task 4;
  - the export section says what the file contains and that it must be kept private;
  - the rebuild procedure follows §4.9;
  - every `fcms_admin_`, `fcms_read_`, `fcms_member_`, permission and `invite` mention is removed;
  - the same "who does what" wording as the README replaces any text saying a human must deploy.
- **Version:** run `npm version 0.4.0 --no-git-tag-version`, and update the version test to `0.4.0`.

- [ ] **Step 1: Update the version test** to expect `0.4.0`, then run `npx vitest run cli/test/deploy.test.ts`. Expected: FAIL.
- [ ] **Step 2: Bump the version, and edit README.md and reference.md.**
- [ ] **Step 3: Verify.** Run `npm test && npm run typecheck && npm run build`. Expected: all PASS.

  Then run `grep -rnE "fcms_(admin|read|member)_|--allow|invite <|femtocms init|write_drafts" README.md docs/reference.md cli/src worker/src`. Expected: no matches.
- [ ] **Step 4: Commit**: `docs: users and roles, rebuild procedure; release 0.4.0`

---

## After the plan (controller, with the owner's approval)

- **Role-play:** give a fresh AI the `keys create --invite` text for a contributor. Expected: it drafts, shares a preview and requests review, and never publishes.
- **Real Cloudflare,** with the owner's approval:
  - run the rebuild procedure from a 0.3.x site;
  - confirm that `upgrade` refuses a 0.3.x site;
  - confirm that the owner's MCP key from before the rebuild still works afterwards.
