# Entry revisions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every change to an entry's content keeps the previous state as a revision, so an admin (or anyone who may edit the entry) can list, read and restore earlier versions — including after a leaked member key rewrote it many times.

**Architecture:** A new table `entry_revisions` holds full snapshots. `saveRow` in `worker/src/core/entries.ts` (the single write path for updates, publish, unpublish, single PUT and restore) writes the snapshot, the update and the pruning in one D1 batch. Import does the same for entries it overwrites. Entries gain `updated_by` (the key name of the last content change). Revisions are exposed through core functions used by HTTP, MCP and the CLI.

**Tech Stack:** TypeScript, Hono, Cloudflare Workers + D1, `@modelcontextprotocol/sdk`, zod, commander, vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-femtocms-revisions-design.md` (Japanese; binding). It builds on `docs/superpowers/specs/2026-12-10-femtocms-team-keys-design.md`.

**Prerequisite:** `docs/superpowers/plans/2026-12-10-femtocms-team-keys.md` is fully implemented. This plan uses from it: `Ctx.key` (`{ name, permissions } | null`), `createCtx(env, origin, role, key?)`, `assertCanEdit(ctx, { status, createdBy })`, `assertMember(ctx)`, `canSeeDrafts(role)` (`worker/src/core/access.ts`, `worker/src/core/entries.ts`), migration `0002`, MCP per-permission tool registration.

## Global Constraints

- Code, comments, test names, CLI output and docs are English. Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- A revision is written when an entry's content (`data`, `slug`, `status`, `published_at`) changes through: update, publish, unpublish, single-collection PUT, restore, and import overwriting an existing entry (merge or replace, trashed or not). The revision holds the state **before** the change.
- No revision when: the entry is created; nothing in the content changed (compare `data` as JSON regardless of key order); the review flag changes; the entry is trashed or restored from the trash.
- Revision fields: `id` (`newId("r")`), `entry_id`, `slug`, `status`, `data`, `published_at`, `authored_by` (the replaced row's `updated_by`), `replaced_by` (`ctx.key?.name ?? null`), `replaced_at` (`ctx.now()` ISO).
- `entries.updated_by` = `ctx.key?.name ?? null`, written on create and on every content save (including restore and import).
- Retention per entry: keep the newest 20 revisions, plus the newest revision of each distinct `authored_by` (NULL counts as one author). Delete the rest in the same batch that adds a revision.
- Restore replaces `data`, `slug`, and `published_at` (only when the revision's `published_at` is not NULL; otherwise keep the current value). It never changes `status`. It needs `assertCanEdit` for the entry's current state. It validates like `putSingle` with the current status (required fields enforced when published; refs checked; unknown stored keys kept via `persistable`). Slug clashes give today's `conflict`.
- Visibility: listing and reading revisions need admin or member (`assertMember`); read keys and the public never see them. Revisions of trashed entries can be listed and read, not restored.
- Permanently deleting an entry (directly, via `emptyTrash`, or with its collection) deletes its revisions in the same batch. Trashing keeps them.
- Revisions are not exported or imported.
- Migration `0003` keeps a 0.2.0 Worker working: `updated_by` is nullable; the new table is unused by old code.

## Review Focus

1. One key making 30 edits must not push out the newest revision written by anyone else. Expected: the other author's newest revision survives and can be restored. Test: Task 1.
2. Restoring never changes publication: a contributor restoring a draft-era revision onto a published entry is forbidden (needs `edit_published`); an editor restoring it keeps the entry published. Test: Task 2.
3. Read keys and the public cannot list or read revisions over HTTP (401/403), and a read key cannot reach `/mcp`. Test: Task 3.
4. Mismatched ids: a revision id that belongs to another entry, or an entry that is in the trash, gives `not_found` (with a hint to restore the entry first for the trashed case) and changes nothing. Test: Task 2.
5. Import of an export that contains the same entry ids, with identical and with changed content: changed entries gain exactly one revision each, identical ones none, and the whole import still succeeds or fails as one batch. Test: Task 2.

---

### Task 1: Revisions table and recording on save

**Files:**
- Create: `worker/migrations/0003_entry_revisions.sql`, `worker/src/core/revisions.ts`
- Modify: `worker/src/core/entries.ts` (`saveRow`, `createEntry`, `toRecord`), `worker/src/core/types.ts` (`EntryRecord.updatedBy`), `worker/test/setup.ts` (add `entry_revisions` to the per-test wipe, before `entries`)
- Test: `worker/test/revisions.test.ts` (new), `worker/test/migrations.test.ts`

**Interfaces:**
- Produces:
  - `revisionStatements(ctx, before: EntryRow, next: Change): D1PreparedStatement[]` in `revisions.ts` — returns `[]` when the content is unchanged, else the INSERT plus the pruning DELETE. Used by `saveRow` (and by import in Task 2).
  - `sameContent(before: EntryRow, next: Change): boolean` (exported for tests).
  - `saveRow(ctx, c, row: EntryRow, ch: Change)` takes the full current row instead of its id; it runs revision statements, the UPDATE (setting `updated_by`) and `bumpVersion` in one `ctx.db.batch`.
  - `EntryRecord.updatedBy: string | null`.

- [ ] **Step 1: Write the failing tests** (`revisions.test.ts`, contexts built with `createCtx(env, origin, "admin", { name: "owner" })` and a member editor `{ name: "hanako" }`)
  - "update keeps the previous state": after `updateEntry` changing the title, one revision exists with the old title, `authored_by` = the creator's name, `replaced_by` = the updater's name.
  - "publish, unpublish and putSingle each keep one revision"; "restore keeps one" is covered in Task 2.
  - "no revision on create, on an identical update (same data in a different key order), on request/withdraw review, on trash and restore from trash".
  - "retention keeps 20 plus each author's newest": owner writes v1; hanako updates 30 times; there are 21 revisions; the oldest one (authored by owner) is among them.
  - "updatedBy follows the last content change" and is not changed by `requestReview`.
  - `migrations.test.ts`: applying all migrations to a 0.2.0 database leaves existing entries with `updated_by IS NULL` and an empty `entry_revisions`.
- [ ] **Step 2: Run and see them fail** — `npx vitest run worker/test/revisions.test.ts worker/test/migrations.test.ts`
- [ ] **Step 3: Implement.** `0003_entry_revisions.sql`: `ALTER TABLE entries ADD COLUMN updated_by TEXT`; `CREATE TABLE entry_revisions (...)` with the Global Constraints columns; `CREATE INDEX entry_revisions_entry ON entry_revisions(entry_id, replaced_at)`. Pruning keeps rows ranked 1–20 by `replaced_at DESC, rowid DESC` for the entry, or ranked 1 within `PARTITION BY COALESCE(authored_by, '')` (key names are never empty, so `''` is safe for NULL).
- [ ] **Step 4: Run** the two files, then `npm test`.
- [ ] **Step 5: Commit** — `feat(worker): keep entry revisions on every content change`

### Task 2: Read and restore revisions; deletion and import

**Files:**
- Modify: `worker/src/core/revisions.ts`, `worker/src/core/entries.ts`, `worker/src/core/trash.ts`, `worker/src/core/transfer.ts`
- Test: `worker/test/revisions.test.ts`, `worker/test/trash.test.ts`, `worker/test/transfer.test.ts`

**Interfaces:**
- Consumes: Task 1 `revisionStatements`, `saveRow`.
- Produces:
  - `RevisionSummary = { id: string; replacedAt: string; authoredBy: string | null; replacedBy: string | null; status: Status; slug: string | null; title: string }` (title chosen like the trash list: first non-empty `text` field, else slug, else entry id — reuse or extract `entryTitle` from `trash.ts`).
  - `Revision = RevisionSummary & { entryId: string; data: Record<string, unknown>; publishedAt: string | null }`.
  - `listRevisions(ctx, collection, idOrSlug): Promise<RevisionSummary[]>` (newest first, trashed entries included).
  - `getRevision(ctx, collection, idOrSlug, revisionId): Promise<Revision>`.
  - `restoreRevision(ctx, collection, idOrSlug, revisionId): Promise<EntryRecord>`.

- [ ] **Step 1: Write the failing tests**
  - "restore brings back data, slug and publishedAt and keeps status": publish v1 (slug `a`, date D1), update to slug `b`, title changed, date D2; restore the revision → slug `a`, old title, date D1, still published; a new revision holds the pre-restore state, so restoring that one undoes the restore.
  - "a revision with no publishedAt keeps the current date".
  - "restore needs permission for the current state": a contributor restoring on a published entry → forbidden; on its own draft → ok; on another key's draft → forbidden.
  - "restore validates against today's collection": a revision referencing media now in the trash → `validation_failed` with a hint mentioning the trash; a revision slug now used by another entry → `conflict`; a published entry with a revision missing a required field → `validation_failed`.
  - "ids must match": a revision of entry A requested via entry B → `not_found`; an entry in the trash → `not_found` whose hint says to restore the entry from the trash first; `listRevisions` and `getRevision` still work for the trashed entry.
  - "read keys and the public cannot list revisions" (forbidden / unauthorized).
  - `trash.test.ts`: `deletePermanently`, `emptyTrash`, and permanently deleting a trashed collection remove that entry's revisions; trashing does not.
  - `transfer.test.ts`: importing an export where one entry changed and one is identical adds exactly one revision (to the changed one, `replaced_by` = importing key name, `authored_by` = the old `updated_by`) and sets `updated_by` on every imported entry; in `replace` mode the same holds for entries that were moved to the trash and brought back; an import that fails validation writes no revision.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Import: before building the batch, read the existing rows for the imported entry ids (any `deleted_at`), and add `revisionStatements` for each before its upsert, inside the existing single batch; the upsert sets `updated_by`.
- [ ] **Step 4: Run** the three files, then `npm test`.
- [ ] **Step 5: Commit** — `feat(worker): list, read and restore revisions; clean up on delete; keep revisions on import`

### Task 3: HTTP, OpenAPI and MCP

**Files:**
- Modify: `worker/src/http/routes.ts`, `worker/src/core/openapi.ts`, `worker/src/core/openapi-common.ts`, `worker/src/core/present.ts`, `worker/src/mcp/server.ts`
- Test: `worker/test/http.test.ts`, `worker/test/openapi.test.ts`, `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: Task 2 functions.
- Produces:
  - `GET /api/:c/:id/revisions` → `{ items: RevisionSummary[] }`; `GET /api/:c/:id/revisions/:rid` → `Revision`; `POST /api/:c/:id/revisions/:rid/restore` → the presented entry. For a single collection, `:id` is its entry's id (no special route).
  - Presented entries carry `updatedBy` only when `canSeeDrafts(ctx.role)` (like `createdBy`).
  - MCP tools `list_revisions` and `get_revision` (`{ collection, id }`, plus `revisionId`) for admin and every member; `restore_revision` (`{ collection, id, revisionId }`) for admin and keys with any of `write_drafts`, `edit_others`, `edit_published`.
  - Instructions (admin and member) gain: `If an entry was overwritten by mistake, list_revisions and restore_revision bring back an earlier version. Restoring never changes whether the entry is published.`

- [ ] **Step 1: Write the failing tests**
  - HTTP: the three routes work for an admin key; a read key → 403 and anonymous → 401 on the two GETs; a contributor restoring on a published entry → 403; anonymous `GET /api/news/<id>` has no `updatedBy`.
  - OpenAPI lists the three paths.
  - MCP: a contributor sees `list_revisions`, `get_revision`, `restore_revision`; a member with only `upload_media` sees the first two but not `restore_revision`; a full list → get → restore round trip works for an editor.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Register the revision routes before `/:c/:id` patterns that could swallow them.
- [ ] **Step 4: Run** the three files, then `npm test`.
- [ ] **Step 5: Commit** — `feat: revisions over HTTP and MCP`

### Task 4: CLI, invite text and docs

**Files:**
- Modify: `cli/src/commands/content.ts`, `cli/src/commands/invite.ts`, `README.md`, `docs/reference.md`
- Test: `cli/test/commands.test.ts`, `cli/test/invite.test.ts`

**Interfaces:**
- Produces:
  - `femtocms entries revisions <collection> <id> [revisionId] [--json]`: without `revisionId`, a table `replacedAt`, `authoredBy`, `replacedBy`, `status`, `title`, `id` (`-` for null names; dates in the same format as `entries list`); with it, the revision as JSON-like output (`print` with the existing JSON/human conventions).
  - `femtocms entries restore-revision <collection> <id> <revisionId> [--json]`: prints the restored entry like `entries get`.
  - The invite message's key-handling part gains one sentence: `An admin can bring back an earlier version of any entry you change.` and still fits in 40 lines.

- [ ] **Step 1: Write the failing tests**
  - `entries revisions news e_1` sends `GET /api/news/e_1/revisions` and prints the table header; with `r_1` sends `GET /api/news/e_1/revisions/r_1`; `restore-revision news e_1 r_1` sends `POST /api/news/e_1/revisions/r_1/restore`.
  - The invite message contains the new sentence and is at most 40 lines.
- [ ] **Step 2: Run and see them fail** — `npx vitest run cli/test`
- [ ] **Step 3: Implement**, then docs: a "Revisions" section in `docs/reference.md` (when revisions are kept, the retention rule, restore keeps status, who can see and restore, not exported, size estimate: about 25 revisions per entry; 200 entries of 5 KB ≈ 25 MB, well within D1's 500 MB free database size); add the routes and MCP tools to their reference tables; add `entries revisions` / `restore-revision` as one line in the README Commands table.
- [ ] **Step 4: Run** `npm test`, `npm run typecheck`, `npm run build`.
- [ ] **Step 5: Commit** — `feat(cli): revisions commands; docs for revisions`

## Controller verification after Task 4 (not a subagent task)

- Local upgrade check with a 0.2.0 `.femtocms/` folder (as in the team-keys plan): after `dev` with the new build, edit an old entry, list its revisions, restore it.
- Leak drill on the local site: create a contributor and an editor with `invite`; with the editor key overwrite a published entry 25 times through MCP; with the admin key, list revisions and restore the owner's version; check the page shows the original text.
