# Team keys (member keys, review requests, invite) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a site owner give each teammate a `member` API key with chosen permissions (WordPress-like contributor / editor presets), let contributors mark drafts "review requested", and print a ready-to-send invite text with `femtocms invite <name>`.

**Architecture:** A new key kind `member` carries a permission list stored in `api_keys.permissions`. The request's key name and permissions travel in `Ctx`. One core module (`worker/src/core/access.ts`) decides every member write, and every write path (HTTP and MCP) goes through core. Entries gain `created_by` (key name) and `review_requested_at`. The CLI gains role presets, `entries request-review/withdraw-review` and `invite`.

**Tech Stack:** TypeScript, Hono, Cloudflare Workers + D1 + R2, `@modelcontextprotocol/sdk`, zod, commander, vitest (`@cloudflare/vitest-pool-workers` for `worker/test`, node for `cli/test`).

**Spec:** `docs/superpowers/specs/2026-12-10-femtocms-team-keys-design.md` (Japanese; binding). Read it before starting any task.

## Global Constraints

- Code, comments, test names, CLI output, README and `docs/reference.md` are English. The README is English only.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- Key kinds: `admin` (`fcms_admin_`), `read` (`fcms_read_`), `member` (`fcms_member_`). Secret part stays 32 alphanumerics.
- Permission names, in this canonical order: `write_drafts`, `edit_others`, `publish`, `edit_published`, `upload_media`.
- Presets: `contributor` = `write_drafts`, `upload_media`; `editor` = all five. Only the CLI knows preset names; the API stores and receives the expanded list.
- Display kind: `admin`, `read`, `contributor` (permissions exactly equal the preset), `editor` (exactly equal), else `custom`.
- No key expiry. No Author role. No per-collection permissions.
- Members can never: delete media, create/change/delete collections, delete permanently, empty the trash, restore collections or media from the trash, manage keys, export/import/reset, `PUT /api/media/:id`.
- All members can: read all collections (incl. non-public), read all entries incl. drafts and review-requested, create preview URLs, list and read media, list the trash.
- Write rules (spec §4.5), admin always passes:
  - create as draft: `write_drafts` or `publish`; create as published: `publish`.
  - edit a draft: own draft (`created_by` equals the key name) → `write_drafts`; any other draft, including `created_by` NULL → `edit_others`.
  - edit a published entry: `edit_published`.
  - publish / unpublish: `publish`.
  - trash or restore a draft: same as editing it. Trash or restore a published entry: `edit_published` AND `publish`. Restore judges the entry's stored status (trashing does not change it).
  - single-collection PUT: no entry → create rule; entry exists → edit rule for its current status, plus `publish` when the PUT changes the status.
- Forbidden answers are `FemtoError("forbidden", …)` with a `hint`. The publish hint is exactly: `This key cannot publish. Call request_review and ask someone whose key can publish.`
- `created_by` = the key's name (admin keys too), set on create, never changed by edits, NULL for entries made before 0.3.0, for imported entries and for internal contexts without a key.
- The review flag is a column (`review_requested_at`); status stays `draft`. API/MCP show `reviewRequested: true|false`. Publishing clears it; edits keep it. List filter `status=pending` = drafts with the flag.
- Migration `0002` must leave a 0.2.0 Worker working (new columns nullable or defaulted, old roles still valid, `bootstrapSql`'s INSERT still valid).
- Invite text is English, about 40 lines max, contains only the newly created key, never the caller's key.

## Review Focus

1. A member reaching an admin-only or unpermitted write by another path: `create_entry` on a single collection (it calls `putSingle`), `PUT /api/media/:id`, `POST /api/trash/:id/restore` for a collection or media id, `update_entry` with `publishedAt` on a published entry. Expected: `forbidden` on every path, HTTP and MCP alike. Tests: Task 3 and Task 4 matrices include these paths.
2. A contributor removing a published entry from the site through the trash (trash it, or restore a trashed published entry). Expected: `forbidden` unless the key has both `edit_published` and `publish`. Test: Task 4.
3. Ownership with missing names: an entry with `created_by` NULL must never count as "own", and a context without a key (`key: null`) owns nothing. Expected: editing such a draft needs `edit_others`. Test: Task 3.
4. Upgrade: a database migrated with `0002` still serves existing admin/read keys, `bootstrapSql` output still inserts, and rows written by a 0.2.0-shaped INSERT (no new columns) are valid. Test: Task 1 migration test.
5. Read keys and the public never see drafts or the review flag: `status=pending` from a read key or anonymously returns only published entries (like `draft` does today), and `reviewRequested`/`createdBy` are absent from their responses. Test: Task 5.

---

### Task 1: Schema, key format and permission definitions

**Files:**
- Create: `worker/migrations/0002_member_keys.sql`
- Create: `worker/src/core/permissions.ts` (pure module, no Env/D1 imports; the CLI imports it)
- Modify: `worker/src/core/key-format.ts`, `worker/src/core/types.ts`
- Test: `worker/test/migrations.test.ts` (new), `worker/test/keys.test.ts`

**Interfaces:**
- Produces:
  - `type Permission = "write_drafts" | "edit_others" | "publish" | "edit_published" | "upload_media"`
  - `PERMISSIONS: readonly Permission[]` (canonical order), `PRESETS: { contributor: readonly Permission[]; editor: readonly Permission[] }`
  - `normalizePermissions(input: unknown): { ok: true; permissions: Permission[] } | { ok: false; message: string }` — array of known names, non-empty, de-duplicated, returned in canonical order.
  - `keyKind(role: "admin" | "read" | "member", permissions: readonly Permission[]): "admin" | "read" | "contributor" | "editor" | "custom"`
  - `type Role = "admin" | "member" | "read" | "public"` in `types.ts`
  - `MEMBER_KEY_PREFIX = "fcms_member_"`; `KEY_RE` accepts admin, read and member; `generateKey(role: "admin" | "read" | "member")`.

- [ ] **Step 1: Write the failing tests**
  - `keys.test.ts`: `normalizePermissions(["upload_media","write_drafts","write_drafts"])` → `{ ok: true, permissions: ["write_drafts","upload_media"] }`; `normalizePermissions([])`, `(["delete"])`, `("publish")` → `ok: false`. `keyKind("member", PRESETS.editor)` → `"editor"`; `keyKind("member", ["write_drafts"])` → `"custom"`; `keyKind("read", [])` → `"read"`. `generateKey("member")` matches `/^fcms_member_[0-9a-zA-Z]{32}$/` and `KEY_RE`.
  - `migrations.test.ts` "0002 keeps 0.2.0 data and keys working": drop every table including `d1_migrations`, apply only the first migration from `env.TEST_MIGRATIONS`, insert an admin key with the SQL from `bootstrapSql(...)` and an entry with the 0.2.0 column list, apply all migrations, then assert: the key row keeps id/hash/role and has `permissions = '[]'`; the entry has `created_by IS NULL` and `review_requested_at IS NULL`; inserting a row with `role = 'member'` succeeds and `role = 'owner'` fails; `bootstrapSql(...)` for a second key still inserts.

- [ ] **Step 2: Run them and see them fail** — `npx vitest run worker/test/keys.test.ts worker/test/migrations.test.ts`

- [ ] **Step 3: Implement**
  - `0002_member_keys.sql`: rebuild `api_keys` (create new table with `role TEXT NOT NULL CHECK (role IN ('admin','read','member'))` and `permissions TEXT NOT NULL DEFAULT '[]'`, copy rows, drop old, rename); `ALTER TABLE entries ADD COLUMN created_by TEXT`; `ALTER TABLE entries ADD COLUMN review_requested_at TEXT`. Keep `hash` UNIQUE.
  - `permissions.ts`, `key-format.ts`, `types.ts` per Interfaces.

- [ ] **Step 4: Run them and see them pass**, then `npm run typecheck` (fix any exhaustiveness errors that the widened `Role` reveals by keeping today's behaviour for `member` = treated like `read` for now; Tasks 2–5 change that).

- [ ] **Step 5: Commit** — `feat(worker): member key kind, permission definitions and migration 0002`

### Task 2: Key identity in Ctx; creating and listing member keys

**Files:**
- Modify: `worker/src/core/context.ts`, `worker/src/core/keys.ts`, `worker/src/http/auth.ts`, `worker/src/http/routes.ts` (keys routes only), `worker/src/core/openapi-common.ts` (key schemas)
- Test: `worker/test/keys.test.ts`, `worker/test/http.test.ts`

**Interfaces:**
- Consumes: Task 1 `Permission`, `normalizePermissions`, `generateKey`.
- Produces:
  - `Ctx.key: { name: string; permissions: ReadonlySet<Permission> } | null` (null for public and for internal/test contexts).
  - `createCtx(env, origin, role, key?: { name: string; permissions?: readonly Permission[] })` — existing three-argument calls keep compiling.
  - `resolveKey(env, authorization, waitUntil?): Promise<{ role: Role; key: { name: string; permissions: Permission[] } | null }>` replaces `resolveRole` (update every caller).
  - `createKey(ctx, { name, role: "admin" | "read" | "member", permissions?: unknown })` and `ApiKeyInfo` gains `role: "admin" | "read" | "member"` and `permissions: Permission[]` (empty for admin/read).

- [ ] **Step 1: Write the failing tests**
  - `keys.test.ts`: creating `{ role: "member", permissions: ["upload_media","write_drafts"] }` returns a `fcms_member_` key and `info.permissions` `["write_drafts","upload_media"]`; `role: "member"` without permissions, with `[]` or with `["delete"]` → `validation_failed` with an issue at `permissions`; `role: "admin"` with permissions → `validation_failed`; `listKeys` returns `permissions`; `resolveKey` for that key returns `{ role: "member", key: { name, permissions } }`; for an admin key `{ role: "admin", key: { name, permissions: [] } }`; no header → `{ role: "public", key: null }`.
  - `http.test.ts`: `POST /api/keys` with `{name:"hanako", role:"member", permissions:["write_drafts"]}` → 201 and `GET /api/keys` lists it with `permissions`; a member key calling `GET /api/keys` → 403.

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement** per Interfaces. `requireRole(ctx, "admin")` keeps rejecting members with `forbidden`; add the hint `Ask the site owner (an admin key) to do this.` for members. Update the OpenAPI key schemas (role enum adds `member`, `permissions` array).
- [ ] **Step 4: Run** `npx vitest run worker/test/keys.test.ts worker/test/http.test.ts` and `npm run typecheck`.
- [ ] **Step 5: Commit** — `feat(worker): key identity in Ctx; create and list member keys`

### Task 3: Access rules and entry writes

**Files:**
- Create: `worker/src/core/access.ts`
- Modify: `worker/src/core/entries.ts`, `worker/src/core/types.ts` (`EntryRecord.createdBy`)
- Test: `worker/test/access.test.ts` (new), `worker/test/entries.test.ts`

**Interfaces:**
- Consumes: Task 2 `Ctx.key`, `createCtx(…, key)`.
- Produces (all throw `forbidden`, or `unauthorized` for public, like `requireRole`; admin always passes):
  - `assertCanCreate(ctx, status: Status): void`
  - `assertCanEdit(ctx, entry: { status: Status; createdBy: string | null }): void`
  - `assertCanPublish(ctx): void`
  - `assertCanTrash(ctx, entry: { status: Status; createdBy: string | null }): void` (also used for restore)
  - `assertCanUploadMedia(ctx): void`
  - `assertMember(ctx): void` — admin or member (used by read-only member operations in Task 4)
  - `EntryRecord.createdBy: string | null`
- `createEntry`, `updateEntry`, `publishEntry`, `unpublishEntry`, `putSingle` call these instead of `requireRole`; `createEntry` stores `created_by = ctx.key?.name ?? null`.

- [ ] **Step 1: Write the failing tests**
  - `access.test.ts` table test over contexts `admin`, `contributor` (name "hanako"), `editor`, `custom` (`["write_drafts","publish"]`), `read`, `public` and entries `{draft, own}`, `{draft, other}`, `{draft, createdBy null}`, `{published, own}`: each `assert*` passes or throws exactly as the Global Constraints write rules say. Include: a context with `key: null` and role `member` (should not occur, but must not own a NULL-owner entry).
  - `entries.test.ts`:
    - "a contributor creates a draft owned by its key name" (`createdBy === "hanako"`), cannot create with `status: "published"` (forbidden, hint is the exact publish hint), cannot `publishEntry`.
    - "a contributor edits its own draft but not another key's draft or a pre-0.3.0 draft" (insert one row with `created_by` NULL directly).
    - "a contributor cannot change publishedAt of a published entry" (`updateEntry` → forbidden).
    - "putSingle by a contributor": creates when empty; edits own draft; `status: "published"` → forbidden; editing a published single → forbidden; an editor can do all three.
    - "editing keeps createdBy" (editor edits hanako's draft; `createdBy` stays `"hanako"`).

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** `writableCollection` stops checking the role; each write function loads the row, then calls the matching `assert*` before validation, so a forbidden call never reveals validation details. Hints (implementer may adjust wording except the publish hint): edit others → `This key can only edit drafts it created.`; edit published → `This key cannot edit published entries.`; upload → `This key cannot upload media.`
- [ ] **Step 4: Run** `npx vitest run worker/test/access.test.ts worker/test/entries.test.ts`, then the whole `npm test`.
- [ ] **Step 5: Commit** — `feat(worker): per-permission checks for entry writes; record created_by`

### Task 4: Member reads, trash, media and preview

**Files:**
- Modify: `worker/src/core/entries.ts` (`canRead`), `worker/src/core/query.ts` (lines with `role === "admin"`), `worker/src/core/trash.ts`, `worker/src/core/media.ts`, `worker/src/core/preview.ts`, `worker/src/http/routes.ts` (`PUT /api/media/:id` and the preview route)
- Test: `worker/test/trash.test.ts`, `worker/test/media.test.ts`, `worker/test/preview.test.ts`, `worker/test/query.test.ts`, `worker/test/http.test.ts`

**Interfaces:**
- Consumes: Task 3 `assertCanTrash`, `assertCanUploadMedia`, `assertMember`.
- Produces: `canSeeDrafts(role: Role): boolean` (admin or member) in `entries.ts`, used by `canRead` and `query.ts` instead of `role === "admin"`.

- [ ] **Step 1: Write the failing tests**
  - Reads: a member lists drafts (`status: "draft"` and `"all"`), reads a draft by id, uses a draft as a pagination cursor, lists media, reads one media item, lists the trash, creates a preview URL for a draft. A read key still gets only published entries.
  - Trash: a contributor trashes and restores its own draft; trashing hanako's published entry → forbidden; with the entry trashed by an admin, a contributor restoring it → forbidden; an editor can do both. A member restoring a collection id or media id → forbidden. `delete_permanently` and `empty_trash` by an editor → forbidden.
  - Media: a contributor uploads (multipart, base64, URL import) and changes alt; a member without `upload_media` → forbidden; `DELETE /api/media/:id` and `PUT /api/media/:id` by an editor → 403.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** `restoreFromTrash` checks the item kind first: entry → `assertCanTrash` with the stored row; media/collection → `requireRole(ctx, "admin")`. `listTrash` → `assertMember`. `getMediaRecord`, `listMedia`, `createPreviewUrl` → `assertMember`. The three upload functions and `updateMedia` → `assertCanUploadMedia`; the `PUT /api/media/:id` route adds `requireRole(ctx, "admin")` before calling `uploadMedia`.
- [ ] **Step 4: Run** the listed test files, then `npm test`.
- [ ] **Step 5: Commit** — `feat(worker): member reads, trash, media and preview rules`

### Task 5: Review requests

**Files:**
- Modify: `worker/src/core/entries.ts`, `worker/src/core/query.ts`, `worker/src/core/present.ts`, `worker/src/core/types.ts`, `worker/src/http/routes.ts`, `worker/src/core/openapi.ts`, `worker/src/core/openapi-common.ts`
- Test: `worker/test/entries.test.ts`, `worker/test/query.test.ts`, `worker/test/present.test.ts`, `worker/test/http.test.ts`, `worker/test/openapi.test.ts`

**Interfaces:**
- Produces:
  - `requestReview(ctx, collection, idOrSlug): Promise<EntryRecord>`, `withdrawReview(ctx, collection, idOrSlug): Promise<EntryRecord>` — both need `assertCanEdit` and a draft (`bad_request` with hint `Only drafts can be sent for review.` on a published entry). Idempotent.
  - `EntryRecord.reviewRequested: boolean`.
  - `ListStatus` adds `"pending"`; `parseListParams` accepts it.
  - HTTP: `POST /api/:c/:id/review` (request) and `DELETE /api/:c/:id/review` (withdraw), both return the presented entry.
  - Presented entries carry `reviewRequested` and `createdBy` only when `canSeeDrafts(ctx.role)`.

- [ ] **Step 1: Write the failing tests**
  - "requesting review keeps the draft a draft and sets reviewRequested"; "editing keeps the flag"; "publishing clears it, and unpublishing does not bring it back"; "withdrawReview clears it"; "a contributor cannot request review on another key's draft" (forbidden); "request on a published entry" → `bad_request`.
  - Query: `status=pending` returns only flagged drafts for admin/member; for a read key and anonymous it returns published entries only (same as `draft` today).
  - Present: an anonymous `GET /api/news/<published id>` body has no `reviewRequested` or `createdBy`; an admin body has both.
  - OpenAPI documents the two review endpoints and `pending`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Publishing (`publishEntry`, and `putSingle` / `createEntry` writing `published`) writes `review_requested_at = NULL`.
- [ ] **Step 4: Run** the listed files, then `npm test`.
- [ ] **Step 5: Commit** — `feat(worker): review requests and the pending list filter`

### Task 6: MCP for member keys

**Files:**
- Modify: `worker/src/mcp/server.ts`
- Test: `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: Tasks 2–5.
- Produces: `/mcp` accepts admin and member keys (read keys still `forbidden`). Tools registered per key:
  - every member: `list_collections`, `get_collection`, `list_entries`, `get_entry`, `get_preview_url`, `list_media`, `list_trash`
  - `create_entry`: `write_drafts` or `publish`
  - `update_entry`, `delete_entry`, `restore_from_trash`: any of `write_drafts`, `edit_others`, `edit_published`
  - `request_review`, `withdraw_review` (new; `{ collection, id }`): any of `write_drafts`, `edit_others`
  - `publish_entry`, `unpublish_entry`: `publish`
  - `upload_media`, `update_media`: `upload_media`
  - admin only (unchanged): `create_collection`, `update_collection`, `delete_collection`, `delete_media`, `delete_permanently`, `empty_trash`, `create_key`, `list_keys`, `revoke_key`, `export_data`, `import_data`, `reset_site`
  - `list_entries.status` enum adds `"pending"`; `create_key` gains `role: "admin" | "read" | "member"` and `permissions` (array of the five names).

- [ ] **Step 1: Write the failing tests**
  - "a contributor sees exactly its tools" (compare the sorted `tools/list` names to the expected list for `contributor`, `editor` and admin).
  - "a contributor's workflow": create_entry → request_review → list_entries `status: "pending"` shows it; publish_entry is not in the tool list; calling `update_entry` on an editor's draft returns `isError` with code `forbidden`.
  - "member instructions": a contributor's `instructions` mention `request_review` and say it cannot publish; an editor's mention reviewing `pending` entries; the admin's mention `status "pending"`.
  - "a read key is still rejected at /mcp" (403).
  - "create_key makes a member key" with `permissions: ["write_drafts"]`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Registration helper takes a predicate over `ctx`; the core checks still run inside every tool (registration is a convenience, not the guard).
- [ ] **Step 4: Run** `npx vitest run worker/test/mcp.test.ts`, then `npm test`.
- [ ] **Step 5: Commit** — `feat(mcp): member keys, per-permission tools, review tools`

### Task 7: CLI keys, review commands and invite

**Files:**
- Modify: `cli/src/commands/admin.ts` (keys), `cli/src/commands/content.ts` (entries), `cli/src/index.ts`
- Create: `cli/src/commands/invite.ts`
- Test: `cli/test/admin.test.ts`, `cli/test/commands.test.ts`, `cli/test/invite.test.ts` (new)

**Interfaces:**
- Consumes: `PRESETS`, `PERMISSIONS`, `keyKind` from `worker/src/core/permissions.ts`; HTTP API from Tasks 2 and 5.
- Produces:
  - `keysCreate(client, { name, role?, allow?, deny? })`: `role` is `admin | read | contributor | editor` (default `read`); contributor/editor expand to `{ role: "member", permissions }` after applying `--allow` / `--deny` (comma-separated); `--allow`/`--deny` with admin/read → error; unknown permission name → error listing the five; an empty result → error.
  - `keys list` table columns: `id`, `name`, `kind`, `permissions` (comma-joined or `-`), `prefix`, `state`.
  - `entries list --status pending`; `entries request-review <collection> <id>`; `entries withdraw-review <collection> <id>`.
  - `invite(client, { name, role?, allow?, deny? }): Promise<{ key: string; info: ApiKeyInfo; message: string }>` and command `femtocms invite <name> [--role contributor|editor] [--allow …] [--deny …] [--json]`. Default role `contributor`. Human output prints only `message` to stdout. When the connection URL host is `127.0.0.1` or `localhost`, it writes `Warning: this site is local, so your teammate cannot reach it. Run this against your deployed site.` to stderr and still creates the key.
  - `inviteMessage(input: { siteName: string; url: string; key: string; permissions: Permission[]; collections: { name: string; label: string | null; description: string | null }[] }): string` (pure, exported for tests). Site name from `GET /`; collections from `GET /api/collections`.

- [ ] **Step 1: Write the failing tests**
  - `admin.test.ts`: `keysCreate` with `role: "editor", deny: "publish"` sends `{ role: "member", permissions: ["write_drafts","edit_others","edit_published","upload_media"] }`; `role: "admin", allow: "publish"` throws; `allow: "delete"` throws naming the five permissions; `keys list` human output shows `contributor` for a preset match and `custom` otherwise.
  - `commands.test.ts`: `entries request-review news e_1` sends `POST /api/news/e_1/review`; `withdraw-review` sends `DELETE`; `entries list news --status pending` sends `status=pending`.
  - `invite.test.ts`:
    - the message contains, in order, the six parts of spec §4.9 (purpose with the site name; `claude mcp add --transport http femtocms <url>/mcp --header "Authorization: Bearer <new key>"`; can / cannot lines matching the permissions; one line per collection with label and description; workflow — the contributor variant mentions `request_review` and not publishing, the editor variant mentions publishing; key handling);
    - it is at most 40 lines;
    - it contains the new key exactly once and never the caller's key (the client's key string must not appear);
    - a local URL prints the warning to stderr; `--json` prints `{ key, info, message }`.
- [ ] **Step 2: Run and see them fail** (`npx vitest run cli/test`).
- [ ] **Step 3: Implement.** The message uses the permission meanings from spec §4.2 in plain English.
- [ ] **Step 4: Run** `npx vitest run cli/test`, then `npm test` and `npm run typecheck`.
- [ ] **Step 5: Commit** — `feat(cli): member key presets, review commands and invite`

### Task 8: Documentation

**Files:**
- Modify: `README.md` (Commands table: `invite`, one line), `docs/reference.md` (CLI, HTTP API, MCP, Security sections)

- [ ] **Step 1:** Document: key kinds and the five permissions; presets; what every member can and cannot do; the write rules table (spec §4.5) in English; review requests and `status=pending`; `invite`; the line `There is no Author role: use contributor when posts should be reviewed, editor when you trust the person to publish.`; that a leaked member key should be revoked with `femtocms keys revoke <id>`.
- [ ] **Step 2:** `npm test` (guide/check tests read README nowhere, but run anyway) and read the README once top to bottom: no section repeats another.
- [ ] **Step 3: Commit** — `docs: member keys, review requests and invite`

## Controller verification after Task 8 (not a subagent task)

- `npm test`, `npm run typecheck`, `npm run build`.
- Local upgrade check: copy a `.femtocms/` folder created by femtocms 0.2.0 (`npx femtocms@0.2.0 dev` once in a scratch folder, add one entry), then run the new build's `dev` in the same folder: migrations apply, the old admin key still works, the old entry can be edited.
- Role-play (spec §7): paste an `invite` text (local site, contributor) into a fresh Opus 5.5 agent and check it creates a draft and requests review without help.
