# femtocms 0.4.0: removals, users and keys — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make femtocms 0.4.0 smaller and clearer in two steps:
- remove the features listed in spec §4.13;
- replace name-keyed API keys and the five-permission model with a `users` table that has four fixed roles, plus keys that belong to users.

The schema is squashed into a single file guarded by a schema version, and the 0.1.0 leftovers go.

**Architecture:**
- **Removals first** (Tasks 1–5). Each leaves the whole suite green and shrinks the code the identity rewrite must touch.
- **Identity** (Tasks 6–8). The Worker resolves a bearer key to a user (`ctx.user`), and every rights check becomes a role check. Authorship columns store user ids, which presenters turn into current names. Pure shared modules (`roles.ts`, `schema.ts`, `key-format.ts`) serve both the Worker and the CLI.
- **The rest** (Tasks 9–13). Export/import, the CLI (`users …`, `keys …`, schema check, owner bootstrap), then the docs.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, D1 (SQLite), R2, MCP SDK (zod), commander, vitest (`@cloudflare/vitest-pool-workers` for `worker/test`).

**Spec:** `docs/superpowers/specs/2026-12-11-femtocms-users-design.md`. It is binding: where this plan is silent, the spec decides. The removal details and file locations are in `/private/tmp/claude-501/s/072172784103/scratchpad/inventory-0.4.md`, which is helpful but not binding.

## Global Constraints

- **Version and compatibility:** version `0.4.0`, and no compatibility code anywhere: no migration from 0.3.x data, no reading of `api_keys`, no old key prefixes.
- **Small core:** femtocms stays very small, and removing is preferred over adding. Do not add options, tools or endpoints that the spec does not name.
- **Roles:** exactly `admin`, `editor`, `contributor` and `reader`, with the role-to-rights table in spec §4.2 taken verbatim. No per-key permissions and no `--allow`/`--deny`.
- **Owner:** id `u_owner`, initial name `owner`. It is always `admin` and never removed, and its last active key cannot be revoked.
- **Keys:** the format is `fcms_` + 32 characters from `[0-9a-zA-Z]`, with `KEY_RE = /^fcms_[0-9a-zA-Z]{32}$/`. Store only the SHA-256 and the first 16 characters.
- **User ids:** `newId("u")`. The `m_` prefix stays media's.
- **User names:** trimmed, 1–100 characters, no control characters, and unique case-insensitively (`COLLATE NOCASE`).
- **Reserved collection names:** add `users` and `me`; remove `openapi.json`.
- **Schema version:** `settings.schema_version = '1'` and `SCHEMA_VERSION = 1`, with a single `worker/migrations/0001_init.sql`.
- **MCP:** no user or key tools.
- **Kept:**
  - `?preview=` in the API and embed.js;
  - `--ttl`/`ttlSeconds`;
  - `single` collections;
  - collection trash;
  - `check`, `guide` and `--preset`;
  - the undocumented `POST /api/reset`, which `destroy` uses.
- **Language and errors:** English everywhere (code, tests, CLI output, docs). Errors keep the `FemtoError` shape and carry a `hint` that says what to do next.
- **Dependencies:** none new.
- **Commits:** every commit message ends with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- **Binding rule:** a reader or contributor can never change what the public site shows, by any path.

## Review Focus

1. **Case-insensitive user names** everywhere a user is named: the `:user` path, CLI arguments, add, rename and the import clash check. Renaming `hana` to `Hana` is allowed; renaming to a case variant of another user's name is a `conflict`. → Tasks 6, 7, 10.
2. **What counts as an "empty" site for import.** A fresh site whose only rows are the owner and its keys is empty. One collection, one media item or one trash item makes it non-empty, and the import is refused before anything is written. → Task 4 (definition), Task 9 (with users).
3. **Old HTML that uses removed embed attributes** (`data-prevnext`, `data-pager="pages"`, `data-param`, `data-heading`, `<template data-pager|data-prevnext|data-empty|data-error>`):
   - `check` names each removed attribute in a warning that says it was removed in 0.4.0;
   - embed.js ignores the attribute and still renders the list or article.
   → Task 2.
4. **Noisy `cf` output** while reading the schema version, with warnings or banners around the JSON. The check still decides correctly. Unparseable output stops with `cf`'s output and is never read as "new database". → Task 11.
5. **`dev --reset` while a local server is running** for the folder: it refuses and says to stop it first. → Task 11.

## Red window

- Tasks 1–5 each leave `npm test` fully green.
- The identity switch crosses layers:
  - after Task 6, only `worker/test/http.test.ts` (users/keys routes) and `worker/test/mcp.test.ts` may be red;
  - after Task 7, only `mcp.test.ts`;
  - from Task 8 on, all of `worker/test` and the worker typecheck are green;
  - from Task 12 on, everything is green.
- A task never deletes a module that a still-red file imports at runtime. `permissions.ts` survives until Task 8.

---

## Part A: removals (spec §4.13)

### Task 1: Remove OpenAPI, the CORS allow-list, the edge cache and `--domain`

**Files:**
- Delete: `worker/src/core/openapi.ts`, `openapi-common.ts`, `openapi-fields.ts`, `worker/test/openapi.test.ts`, `worker/src/http/cache.ts`, `worker/test/cache.test.ts`
- Modify:
  - `worker/src/http/routes.ts`, `worker/src/index.ts` (the `openapi` URL in `GET /`, CORS `*`)
  - `worker/src/core/ids.ts` (drop `openapi.json` from the reserved names), `context.ts` (drop `bumpVersion`/`bumpVersionStatement` and their callers), `worker/src/mcp/server.ts` (instruction mentions)
  - `cli/src/commands/deploy.ts` (`--domain`, `checkDomain`, `--cors-origins`, `normalizeCorsOrigins`, `withCors`), `cli/src/deploy/build-output.ts` (`domains`, `CORS_ORIGINS`), `cli/src/config.ts` (`site.domain`, `site.corsOrigins`), `worker/src/env.ts`
  - `worker/test/setup.ts` (no `content_version` seeding)
- Test: `worker/test/root.test.ts`, `worker/test/http.test.ts`, `cli/test/deploy.test.ts`, `cli/test/build-output.test.ts`

- [ ] **Step 1: Write the failing tests:**
```ts
it("GET /api/openapi.json is 404 and GET / has no openapi url", …)
it("an /api response allows every origin (Access-Control-Allow-Origin: *) with no CORS_ORIGINS setting", …)
it("public reads keep Cache-Control max-age=60 and an ETag; keyed reads stay private, no-store", …)
it("deploy and upgrade reject --domain and --cors-origins as unknown options", …)
it("the build output has no domains and no CORS_ORIGINS", …)
it("openapi.json is no longer a reserved collection name", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/root.test.ts worker/test/http.test.ts cli/test/deploy.test.ts cli/test/build-output.test.ts`. Expected: FAIL.
- [ ] **Step 3: Remove the code, the tests of removed behaviour, and the CORS/cache/domain fields in profiles.**
- [ ] **Step 4: Verify.** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**: `refactor: remove OpenAPI, the CORS allow-list, the edge cache and deploy --domain`

---

### Task 2: Slim embed.js; update `guide news` and `check`

**Files:**
- Modify: `worker/src/public/embed.client.js`, `cli/src/commands/guide.ts`, `cli/src/commands/check.ts`
- Test: `worker/test/root.test.ts` (or wherever the embed tests live), `cli/test/guide.test.ts`, `cli/test/check.test.ts`

**Rules (spec §4.13 item 2):**
- **Kept:** `data-pager="more"` and `data-more-label`.
- **Removed:**
  - `data-pager="pages"`, `data-page-param`, the prev/next labels and `data-prevnext`;
  - `<template data-pager>`, `<template data-prevnext>`, `<template data-empty>` and `<template data-error>`;
  - `data-heading` and `data-param`. The article is always found by `slug`.
- **On error,** the element is left as it is.
- **The guide's article HTML** becomes `<div data-femtocms-entry="news" data-document-title></div>`. Its structure line drops `nav.fcms-prevnext`.
- **`check`:**
  - drops `data-prevnext`, `data-pager`, `data-error` and `data-empty` from the template `ROLES`;
  - warns once per removed attribute or template it finds, with the wording `<attr> was removed in femtocms 0.4.0 and is ignored`;
  - stops checking `data-param`.

- [ ] **Step 1: Write the failing tests:**
```ts
it("the guide news article and list HTML pass check", …)                       // existing invariant, re-run with new HTML
it("the guide article has no data-prevnext and the structure line has no fcms-prevnext", …)
it("check warns, naming each, for data-prevnext, data-pager=\"pages\", data-param, data-heading and <template data-pager|data-prevnext|data-empty|data-error>", …)   // Review Focus 3
it("embed renders a list with data-pager=\"more\" and a More button; data-pager=\"pages\" renders the list with no pager", …)
it("embed renders an article found by slug and ignores data-prevnext", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run cli/test/guide.test.ts cli/test/check.test.ts worker/test/root.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes.** Rebuild the minified embed with the existing build script.
- [ ] **Step 4: Verify.** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `refactor(embed): one pager mode; drop prev/next and state templates`

---

### Task 3: Remove the `reference` field type and `expand` (reverted)

Reverted by user decision: femtocms must also work as a general-purpose CMS, so the `reference` field type and `expand` stay as in 0.3 (spec §4.13 item 6). Task 3R reverted the removal commit and kept Tasks 1, 2 and 4 as they are; import into an empty site accepts reference fields again.

---

### Task 4: Import only into an empty site; remove `reset` and the MCP transfer tools

**Files:**
- Modify:
  - `worker/src/core/transfer.ts` (drop `mode`/`confirm`, the merge path, restore of trashed collections, revisions on import), `worker/src/core/revisions.ts` (the import copy statements)
  - `worker/src/http/routes.ts` (`POST /api/import` body without `mode`/`confirm`; `POST /api/reset` stays and is undocumented)
  - `worker/src/mcp/server.ts` (remove `reset_site`, `export_data` and `import_data`)
  - `cli/src/commands/admin.ts` (`import` without `--replace`/`--confirm`; remove the `reset` command), `cli/src/commands/deploy-local.ts` (`MANUAL_MOVE`/`FINISH_BY_HAND` become "destroy, then deploy again")
- Test: `worker/test/transfer.test.ts`, `revisions.test.ts`, `mcp.test.ts`, `cli/test/commands.test.ts`, `cli/test/deploy.test.ts`

**Interfaces:**
- `importData(ctx, data)` keeps its signature without `mode` and `confirm`.
- It first checks emptiness: no collections and no media, live or trashed, and no trash items. Users and keys do not count. A non-empty target throws `conflict` with the hint "Import works only into an empty site. Run femtocms dev --reset (local) or destroy and deploy (production) first."

- [ ] **Step 1: Write the failing tests:**
```ts
it("import into a site with only users and keys succeeds", …)                  // Review Focus 2
it("import is refused, writing nothing, when the target has one collection, one media item or one trash item", …)
it("import writes no revisions", …)
it("MCP has no reset_site, export_data or import_data; the CLI has no reset command and import has no --replace/--confirm", …)
it("POST /api/reset still works for destroy (admin, confirm = site name)", …)
it("a failed deploy transfer says to destroy and deploy again", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Expected: FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Verify.** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**: `refactor: import only into an empty site; remove reset and the MCP transfer tools`

---

### Task 5: Remove single-item permanent delete and `femtocms.json`

**Files:**
- Modify:
  - `worker/src/core/trash.ts` (`deletePermanently`), `worker/src/http/routes.ts` (`DELETE /api/trash/:id`), `worker/src/mcp/server.ts` (`delete_permanently`)
  - `cli/src/commands/admin.ts` or `content.ts` (`trash delete`)
  - `cli/src/config.ts` (project-file resolution), `cli/src/commands/deploy-local.ts` (`thisFolderUses`)
- Test: `worker/test/trash.test.ts`, `http.test.ts`, `mcp.test.ts`, `cli/test/config.test.ts`, `cli/test/commands.test.ts`, `cli/test/deploy.test.ts`

- [ ] **Step 1: Write the failing tests:**
```ts
it("DELETE /api/trash/:id is 404/405; DELETE /api/trash (empty, confirm) still works", …)
it("MCP has no delete_permanently; the CLI has no trash delete", …)
it("a femtocms.json in the folder is ignored by profile resolution", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Expected: FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Verify.** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**: `refactor: remove single-item permanent delete and femtocms.json`

---

## Part B: users and keys

### Task 6: Schema, roles, users and keys in the Worker core

**Files:**
- Rewrite: `worker/migrations/0001_init.sql` (spec §4.1). Delete `0002_member_keys.sql` and `0003_entry_revisions.sql`.
- Create: `worker/src/core/roles.ts`, `worker/src/core/schema.ts`, `worker/src/core/users.ts`, `worker/test/fixtures/users.ts`, `worker/test/users.test.ts`
- Modify:
  - in `worker/src/core`: `key-format.ts`, `keys.ts`, `context.ts`, `access.ts`, `types.ts`, `ids.ts`, `entries.ts`, `trash.ts`, `revisions.ts`, `present.ts`, `transfer.ts` (only `by`), `preview.ts`, `media.ts`, `query.ts`, `collections.ts`
  - `worker/src/http/auth.ts`
- Tests:
  - rewrite `worker/test/migrations.test.ts`, `keys.test.ts` and `access.test.ts`;
  - update the context construction in the other worker tests;
  - update `worker/test/setup.ts` so it wipes `["entry_revisions", "entries", "media", "keys", "users", "settings", "collections"]`.

**Interfaces (produces):**
- `roles.ts`:
  - `type UserRole = "admin" | "editor" | "contributor" | "reader"`, `USER_ROLES`, `type Role = UserRole | "public"`, `OWNER_ID = "u_owner"`
  - `isStaff(role)`: contributor, editor or admin. These roles may use `/mcp`.
  - `canSeeDrafts(role)`: the same set as `isStaff`.
  - `canPublish(role)`: editor or admin.
- `schema.ts`:
  - `SCHEMA_VERSION = 1`, `type SchemaState = "new" | "current" | "mismatch"`
  - `schemaState(probe: { tables: string[]; version: string | null }): SchemaState`. The result is `"new"` when there is no `entries` table, `"current"` when `version === "1"`, and `"mismatch"` otherwise.
- `key-format.ts`:
  - `KEY_RE`, `generateKey(): string`, `USER_NAME_MAX = 100`
  - `checkUserName(name)`, renamed from `checkKeyName`
  - `bootstrapSql(plainKey: string, nowIso: string): Promise<string>`
- `context.ts`:
  - `interface CallerUser { id; name; role: UserRole }`
  - `Ctx.user: CallerUser | null`, which replaces `Ctx.key`
  - `createCtx(env, origin, role: Role, user?: { id; name })`
  - `requireRole(ctx, "admin" | "reader")`. Its levels are public 0; reader, contributor and editor 1; admin 2. The non-admin hint is "Ask an admin to do this."
- `access.ts`:
  - `assertStaff`, renamed from `assertMember` at every call site, `server.ts` and `routes.ts` included
  - `assertCanCreate`, `assertCanEdit`, `assertCanPublish`, `assertCanTrash`, `assertCanUploadMedia`, by role per spec §4.2
  - "Own" means `createdBy === ctx.user.id`.
- `users.ts` (admin-only except `getMe`):
  - `UserInfo { id; name; role; createdAt; removedAt }`
  - `getMe(ctx)`, which throws `unauthorized` for public callers
  - `listUsers`
  - `addUser(ctx, { name, role }) → { user, restored }`
  - `updateUser(ctx, ref, { name?, role? })`
  - `removeUser(ctx, ref)`, which is idempotent and revokes the user's keys in the same batch
  - `findUser(ctx, ref)`: id first, then name NOCASE
  - `userNames(ctx, ids) → Map<id, name>`
- `keys.ts`:
  - `KeyInfo { id; user: { id; name }; prefix; createdAt; lastUsedAt; revokedAt }`
  - `createKey(ctx, userRef, { replace? })`
  - `listKeys(ctx, userRef?)`
  - `revokeKey(ctx, id)`
  - `resolveCaller(env, authorization, waitUntil?) → { role; user: { id; name } | null }`, which replaces `resolveKey`
- Fixtures: `seedUser(id, name, role)` and `userCtx(role, id, name)`.

**Rules the tests pin:**
- **The bootstrap SQL** inserts the user with a plain `INSERT … SELECT … WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = 'u_owner')`, so a name clash raises a UNIQUE error. The key insert is `INSERT OR IGNORE`. The plaintext key never appears in the SQL.
- **`addUser`:** an active name gives `conflict`, with a hint naming `users set-role`. A removed name revives the user with `restored: true`.
- **The owner:**
  - changing its role or removing it gives `conflict`;
  - revoking its last active key gives `conflict`, through one conditional UPDATE;
  - `createKey` with `replace` inserts the new key and revokes the others in one `db.batch`.
- **`createKey`** for an unknown or removed user gives `not_found`, with the hint "Run users add <name> --role ... first". It never creates a user.
- **`resolveCaller`** accepts a key only when `keys.revoked_at IS NULL AND users.removed_at IS NULL`. Otherwise it throws `unauthorized`, with the same message every time.
- **Writes** store `ctx.user?.id ?? null`. Presenters show `createdBy`, `updatedBy`, `authoredBy` and `replacedBy` via `userNames()`, or null, and only to `canSeeDrafts` roles.

- [ ] **Step 1: Write the failing tests:**
```ts
// migrations.test.ts
it("0001 creates users, keys and schema_version 1, and no api_keys", …)
it("bootstrap twice keeps one owner and one key", …)
it("bootstrap fails when another user is already named owner", …)
it("bootstrap SQL never contains the plaintext key", …)
// users.test.ts
it("addUser creates; a second add of the same name in any case is a conflict with a set-role hint", …)   // Review Focus 1
it("rename to a case variant of the own name is allowed; to another user's name in any case is a conflict", …)
it("removeUser revokes every key at once; history keeps the name", …)
it("addUser with a removed name restores it with the new role and restored: true; old keys stay revoked", …)
it("the owner cannot be demoted or removed", …)
it("getMe returns id, name and role for every role; public gets unauthorized", …)
// keys.test.ts
it("createKey returns a fcms_ key once and stores only hash and prefix", …)
it("createKey for an unknown or removed user is not_found and creates no user", …)
it("replace revokes the others in the same batch; replace on the owner leaves exactly the new key active", …)
it("the owner's last active key cannot be revoked; two concurrent revokes of its last two keys cannot both succeed", …)
it("resolveCaller: valid → role and user; revoked, removed user, malformed or unknown → unauthorized", …)
// access.test.ts: the spec §4.2 table, role × operation, as one table-driven test
// entries.test.ts
it("a contributor edits their draft with a second key and after a rename; createdBy shows the new name", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/migrations.test.ts worker/test/users.test.ts worker/test/keys.test.ts worker/test/access.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes.** Keep `permissions.ts`, because `server.ts` still imports it.
- [ ] **Step 4: Verify.** Run `npx vitest run worker/test --exclude worker/test/http.test.ts --exclude worker/test/mcp.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(worker): users and keys with four roles; single schema with schema_version`

---

### Task 7: HTTP routes for users, keys and me

**Files:**
- Modify: `worker/src/http/routes.ts`, `worker/src/core/ids.ts` (reserve `users` and `me`)
- Test: `worker/test/http.test.ts`

**Routes** (spec §4.6):
- `GET /api/me`
- `GET` and `POST /api/users`
- `PATCH` and `DELETE /api/users/:user`
- `GET /api/keys[?user=]`
- `POST /api/users/:user/keys` with body `{ replace?: boolean }`
- `DELETE /api/keys/:id`
- Remove `POST /api/keys`.

- [ ] **Step 1: Write the failing tests:**
```ts
it("GET /api/me returns the caller for every role and 401 without a key", …)
it("every /api/users and /api/keys route is admin-only: editor, contributor and reader get 403", …)
it("POST /api/users returns { user, restored }", …)
it("PATCH /api/users/Hana finds hana", …)                                       // Review Focus 1
it("POST /api/users/:user/keys with replace revokes the others; an unknown user is 404 with the users add hint", …)
it("users and me are reserved collection names", …)
it("a contributor or reader cannot change the public site over HTTP", …)        // spec §7 list → all 403
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/http.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Run them and confirm they pass.** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(http): /api/me, /api/users and user keys`

---

### Task 8: MCP by role; delete the permission model

**Files:**
- Modify: `worker/src/mcp/server.ts`
- Delete: `worker/src/core/permissions.ts`, along with every remaining `Permission`, `PRESETS` or `keyKind` use in `worker/src`
- Test: `worker/test/mcp.test.ts`

**Rules (spec §4.8):**
- `/mcp` is for `isStaff` roles only. Readers get 403.
- **Tool sets by role:**
  - contributor: every staff tool except `publish_entry`, `unpublish_entry`, the collection writes, `delete_media` and `empty_trash`;
  - editor: adds `publish_entry` and `unpublish_entry`;
  - admin: everything.
  - There are no user or key tools; `create_key`, `list_keys` and `revoke_key` are removed.
- **`create_entry`** has a `status` field only when `canPublish(role)`.
- **Instructions:** three fixed texts. The first line is `You are connected as "<name>" (<role>) on "<site>".` The text keeps the 0.3.0 workflow and mentions no OpenAPI.

- [ ] **Step 1: Write the failing tests:**
```ts
it("tool lists per role are exact for contributor, editor and admin (sorted arrays, toEqual)", …)
it("no role sees any user or key tool", …)
it("reader gets 403 on /mcp", …)
it("instructions start with: You are connected as \"hanako\" (contributor) on \"<site>\".", …)
it("contributor's create_entry has no status field; editor's has draft|published", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/mcp.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes, and delete `permissions.ts`.**
- [ ] **Step 4: Verify.** Run `npx vitest run worker/test && npm run typecheck`. Expected: worker PASS and worker types clean. CLI type errors from Task 10's surfaces may remain.
- [ ] **Step 5: Commit**: `feat(mcp): tools and instructions by role; remove the permission model`

---

### Task 9: Export and import carry users, keys and authorship

**Files:**
- Modify: `worker/src/core/transfer.ts`
- Test: `worker/test/transfer.test.ts`

**Rules (spec §4.7):**
- `ExportData` keeps `format: "femtocms-export", version: 1` and gains optional fields:
  - `users?: { id; name; role; createdAt; removedAt }[]`
  - `keys?: { id; userId; hash; prefix; createdAt; revokedAt }[]`
  - each entry gains `createdBy?`, `updatedBy?` (user ids) and `reviewRequested?`.
- Export always writes these fields.
- **Import** (into an empty site, per Task 4):
  - upsert users by id, with the owner forced to admin and active;
  - insert keys with `INSERT OR IGNORE` by id or hash;
  - entries keep `createdBy`/`updatedBy` when present. Otherwise `created_by` is NULL and `updated_by` is the importer.
- **Validation errors:**
  - a file user whose name (NOCASE) belongs to a different id on the target. The message names both ids.
  - a key whose `userId` is in neither the file nor the target.

- [ ] **Step 1: Write the failing tests:**
```ts
it("export → import into a fresh site keeps users, keys, createdBy/updatedBy and review flags; an exported key authenticates", …)
it("a key whose id or hash already exists is skipped and never changes owner", …)
it("the owner stays admin and active even if the file demotes or removes it", …)
it("a user name that belongs to another id on the target is a validation error naming both; nothing is written", …)
it("a key with an unknown userId is a validation error", …)
it("a 0.3.x export without users/keys/authorship imports as content only", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run worker/test/transfer.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes.** Keep the statement count per batch bounded, as the existing chunked statements do.
- [ ] **Step 4: Run the worker tests and confirm they pass.** Run `npx vitest run worker/test`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(transfer): export and import users, keys and authorship`

---

### Task 10: CLI `users`, `keys`, `login`, the handover message and the export notice

**Files:**
- Create: `cli/src/commands/users.ts`, `cli/src/commands/handover.ts`, `cli/test/users.test.ts`, `cli/test/handover.test.ts`
- Modify: `cli/src/commands/admin.ts`, `cli/src/index.ts`
- Delete: `cli/src/commands/invite.ts`, `cli/test/invite.test.ts`
- Test: `cli/test/commands.test.ts`, `cli/test/admin.test.ts`

**Interfaces:**
- `users.ts`:
  - `usersList`, `usersAdd(client, name, role)`, `usersSetRole`, `usersRename`
  - `usersRemove(client, name, opts: ConfirmOpts & { yes?: boolean })`
  - `users add` prints `Added hanako (contributor)` or `Restored hanako (contributor)`.
  - The `users list` columns are: name, role, state, active keys, created.
- `admin.ts`:
  - `keysCreate(client, user, { invite?, replace? })`
  - `keysList(client, user?)`, with columns id, user, prefix, created, last used and state
  - `keysRevoke` is unchanged.
- `handover.ts`:
  - `handoverMessage({ siteName, url, key, role: "contributor" | "editor" | "admin", collections })`. It is the 0.3.0 invite text with role-based can/cannot lines and steps.
  - `keys create --invite` reads `GET /` and `GET /api/collections` before it creates the key.
  - For a reader, `--invite` is an error before any key is created, with the hint "Use this key on a server and read through the HTTP API."
  - It warns on stderr for a local URL. `--json` prints `{ key, info, message }`.
- `login`:
  - It verifies with `GET /api/me`, accepts any role and prints `Logged in as <name> (<role>)`.
  - The `--key` description is "API key (fcms_...)".
- `exportCmd`:
  - After writing, it prints this line on stderr: `This export contains user names, roles and key hashes. Keep it private.`

- [ ] **Step 1: Write the failing tests:**
```ts
it("users add prints Added …, or Restored … when the server returns restored: true", …)
it("users remove needs --yes without a terminal and sends DELETE after confirmation", …)
it("users set-role/rename send PATCH with the name as typed (any case)", …)        // Review Focus 1
it("keys create <user> posts to /api/users/<user>/keys; --replace sends replace: true", …)
it("keys create for an unknown user shows the users add hint", …)
it("handover messages for contributor, editor and admin contain only the new key and the right lines", …)
it("--invite for a reader fails before any POST; a failed GET / leaves no key behind", …)
it("login accepts a contributor key and prints Logged in as hanako (contributor)", …)
it("export prints the privacy notice on stderr", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run cli/test/users.test.ts cli/test/handover.test.ts cli/test/commands.test.ts cli/test/admin.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes, and delete invite.**
- [ ] **Step 4: Run them and confirm they pass.** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(cli): users and keys commands, handover message, login by /api/me`

---

### Task 10L: Key labels

**Spec:** §4.5 "Key label". Added by the owner after Task 10 started; it touches the Worker and the CLI.

**Files:**
- Modify: `worker/migrations/0001_init.sql`, `worker/src/core/keys.ts`, `worker/src/http/routes.ts`, `worker/src/core/transfer.ts`,
  `cli/src/commands/admin.ts`, `cli/src/index.ts`
- Test: `worker/test/keys.test.ts` (or the existing keys/users test file), `worker/test/http.test.ts`, `worker/test/transfer.test.ts`,
  `cli/test/admin.test.ts`

- [ ] **Step 1: Write the failing tests:**
```ts
it("POST /api/users/:user/keys stores a trimmed label and returns it; GET /api/keys lists it", …)
it("a label over 64 characters or with a control character is a validation_error; an empty label is stored as null", …)
it("export and import keep key labels; a file without label imports as null", …)
it("keys create <user> --label claude-code sends label; keys list shows the label column after user", …)
```
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement the changes.** The column goes straight into the squashed `0001_init.sql` (no new migration; compatibility is not kept).
- [ ] **Step 4: Run `npm run build`, then `npm test` and `npm run typecheck`. Expected: PASS.**
- [ ] **Step 5: Commit**: `feat(keys): optional label per key`

---

### Task 11: The schema check, `dev --reset` and the rebuild procedure

**Files:**
- Create: `cli/src/deploy/schema-check.ts`, `cli/test/schema-check.test.ts`
- Modify: `cli/src/commands/deploy.ts` (`runDev`, `runUpgrade`, `dev --reset`), `cli/src/commands/deploy-local.ts` (`runDeploy`)
- Test: `cli/test/deploy.test.ts`, `cli/test/local.test.ts`

**Interfaces:**
- `readSchemaState(run: Runner, d1Id: string, where: { local: string[] } | "remote"): Promise<SchemaState>`:
  - it reads the table names from `sqlite_master`, then `schema_version` if `settings` exists, through read-only `cf d1` queries;
  - it finds the JSON even when other text surrounds it;
  - if it cannot parse the output, it throws an Error with `cf`'s output, and never returns `"new"`.
- `rebuildProcedure(where: "local" | "production", names: { profile; folder }): string` returns the spec §4.9 steps with the names filled in.
- `assertSchemaCurrent(state, where, names)` throws on `"mismatch"`.
- **Where the check runs:**
  - `runDev`: before `migrations apply`;
  - `runDeploy`: the local database before any `cf` call, then production before `applyMigrations`;
  - `runUpgrade`: production before `applyMigrations`.
- **`dev --reset`:**
  - it refuses with "A local server is running for this folder (port N). Stop it first." when `GET /` on that port answers as femtocms;
  - otherwise it deletes `stateDir(dir)`, keeps `port`, `production` and `key`, and drops `transferredAt`;
  - then it runs as a normal `dev`.

- [ ] **Step 1: Write the failing tests:**
```ts
it("schemaState: no entries → new; '1' → current; entries without schema_version → mismatch; '2' → mismatch", …)
it("readSchemaState finds the JSON when cf prints warnings before and after it", …)       // Review Focus 4
it("readSchemaState throws with cf's output when it cannot parse, and never reports new", …)
it("rebuildProcedure(production) lists export, destroy, dev --reset, --local import, deploy with the names filled in", …)
it("dev stops on a 0.3.x local database before applying migrations", …)
it("deploy with an outdated local database stops before any Cloudflare call", …)
it("deploy stops on an outdated production database before applying migrations", …)
it("upgrade refuses a 0.3.x production database and applies nothing", …)
it("dev --reset keeps port, production and key, clears transferredAt and deletes the state folder", …)
it("dev --reset refuses while a femtocms server answers on the port", …)                  // Review Focus 5
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run cli/test/schema-check.test.ts cli/test/deploy.test.ts cli/test/local.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Run them and confirm they pass.** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(cli): schema version check, dev --reset and the rebuild procedure`

---

### Task 12: Owner bootstrap; remove `init` and the 0.1.0 leftovers; the destroy confirmation

**Files:**
- Modify:
  - `cli/src/commands/deploy.ts`, `cli/src/commands/deploy-local.ts`
  - `cli/src/deploy/site-config.ts` (remove `sitesDir`)
  - `cli/src/config.ts`, `cli/src/commands/admin.ts` (the `--confirm` hints), `cli/src/commands/guide.ts`
- Test: `cli/test/deploy.test.ts`, `cli/test/config.test.ts`, `cli/test/guide.test.ts`

**Rules:**
- **`runDev`:**
  1. It runs `bootstrapSql(state.key, now)`.
  2. It reads `SELECT 1 FROM keys WHERE hash = ? AND user_id = 'u_owner' AND revoked_at IS NULL` through `cf d1 raw --local`.
  3. If no row comes back, it generates a new key, bootstraps it, rewrites `local.json` and logs `Issued a new owner key (the saved one no longer works).`
- **`savedKeyWorks`:** it calls `GET /api/me` and is true only when `user.id === "u_owner"`. Otherwise `provision` issues a new owner key and saves it.
- **Removals:**
  - `init`, `runInit`, `InitOpts`, `provision`'s `makeCurrent`, `sitesDir()` and `destroy`'s `rmSync` of the sites directory, along with the "0.1.0" comments;
  - every "run femtocms init" message now says `femtocms dev`, then `femtocms deploy`.
- **`generateKey()`** takes no role.
- **The `destroy` confirmation** (spec decision 11a): the prompt text and the refusal shown without a terminal and without `--confirm` both contain these lines, with the real profile name. There is no automatic backup.
  - `This deletes the site and all its content (entries, media, users, keys).`
  - `` To keep the content, run `femtocms export --profile <name>` first. ``

- [ ] **Step 1: Write the failing tests:**
```ts
it("dev twice keeps one owner and one key", …)
it("dev issues a new owner key and rewrites local.json when the saved key is not an active owner key", …)
it("deploy re-run reuses a saved key whose /api/me is u_owner; a non-owner or dead key gets a new owner key saved to the profile", …)
it("there is no init command and no message mentions femtocms init", …)
it("destroy no longer touches the sites directory", …)
it("destroy without a terminal and without --confirm refuses, and the message contains `femtocms export --profile <name>`", …)
it("the destroy prompt names entries, media, users and keys, and the export hint", …)
```
- [ ] **Step 2: Run them and confirm they fail.** Run `npx vitest run cli/test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Verify.** Run `npm test && npm run typecheck`. Expected: all PASS.
- [ ] **Step 5: Commit**: `feat(cli): bootstrap the owner by id; remove init and 0.1.0 leftovers; destroy names the export`

---

### Task 13: Docs and version 0.4.0

**Files:** `README.md`, `docs/reference.md`, `package.json`, `package-lock.json`, and the version test in `cli/test/deploy.test.ts`

**Content:**
- **README:**
  - the Commands table shows `users …` and `keys …`, with no `init`, `invite` or `reset`;
  - the onboarding line is "`users add <name> --role contributor`, then `keys create <name> --invite`";
  - "(a person runs these)" is replaced by the spec §1 principle: "Only the first Cloudflare sign-in (browser approval) and enabling R2 (payment method in the dashboard) need a person. deploy, upgrade and destroy may be run by an AI." Publishing still waits for the person's approval of the preview.
- **reference.md** (spec §4.12):
  - "Users and roles" replaces "Keys and permissions";
  - the HTTP table and the MCP tool list follow Tasks 7–8;
  - the export section covers the contents and the privacy notice;
  - the rebuild procedure is described;
  - custom domains are added in the dashboard;
  - the same "who does what" wording appears;
  - remove every mention of the §4.13 removals, the old key prefixes, permissions and `invite`.
- **Version:** run `npm version 0.4.0 --no-git-tag-version`, and update the version test.

- [ ] **Step 1: Update the version test** to `0.4.0`, then run `npx vitest run cli/test/deploy.test.ts`. Expected: FAIL.
- [ ] **Step 2: Bump the version, and edit README.md and reference.md.**
- [ ] **Step 3: Verify.**

  Run `npm test && npm run typecheck && npm run build`. Expected: PASS.

  Then run `grep -rnE "fcms_(admin|read|member)_|--allow|invite <|femtocms init|write_drafts|openapi|cors-origins|--domain|data-prevnext|delete_permanently|reset_site|femtocms\.json" README.md docs/reference.md cli/src worker/src`. Expected: no matches, except the undocumented `/api/reset` route that `destroy` uses.
- [ ] **Step 4: Commit**: `docs: users and roles, smaller surface, rebuild procedure; release 0.4.0`

---

## After the plan (controller, with the owner's approval)

- **Role-play:** give a fresh AI the `keys create --invite` text for a contributor. Expected: it drafts, shares a preview, requests review and never publishes.
- **Real Cloudflare:**
  - check whether a custom domain added in the dashboard survives `upgrade` and `deploy`;
  - run the rebuild procedure from a 0.3.x site;
  - check that `upgrade` refuses a 0.3.x site;
  - check that the owner's MCP key from before the rebuild still works afterwards.
