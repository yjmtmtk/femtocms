# femtocms refactor 1 (0.6.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make femtocms smaller (remove leftovers, dead code, duplication, cursors and import-by-URL) and run the local site on miniflare directly instead of wrangler, with no change to what the HTTP API, MCP tools and CLI do beyond the listed exceptions.

**Architecture:** Low-risk deletions first, then the schema fold, helper consolidation, the two feature removals, the front-door moves into core and the embed's single render system. Each of these is pinned by characterization tests before code moves. Last, a small `local-runner` (bundled by tsup into `dist/cli/`) takes over all local database work and serving. The CLI starts it with `npx -y -p miniflare@<pin>` and reads one JSON result line from its stdout.

**Tech Stack:** TypeScript (tsc 7, `tsc --noEmit`), Hono + MCP SDK on Cloudflare Workers (D1, R2), vitest 4 (workers pool for `worker/test`, node for `cli/test` and `worker/test-dom` with happy-dom), tsup, esbuild, commander, miniflare 5.

**Spec:** `docs/superpowers/specs/2026-12-12-femtocms-refactor-design.md` (binding). Evidence: `docs/superpowers/specs/2026-12-12-femtocms-refactor-survey.md` (finding ids F-x.y; its line numbers match the current `main`) and `docs/superpowers/specs/2026-12-12-femtocms-miniflare-spike.md` (spike code: `git show spike/miniflare-dev:spike/miniflare/serve.mjs`; do not merge that branch).

## Global Constraints

- Anti-goal (spec, verbatim in substance): no change to what the HTTP API, MCP tools or CLI do (status codes, result shapes, which requests succeed or fail), other than B1, B2, the A1 `check` warnings, the A4 schema message and the A7 reserved name. Wording may change only where A6 moves a check or rewrites text. Every wording change goes into the release notes (Task 14).
- No backward compatibility before 1.0. Tests that test removed behaviour are **deleted, not skipped**. All other tests stay green. `npm run typecheck` stays clean.
- Gate after every task: `npm run build:worker && npm run typecheck && npm test`. Tasks that touch `tsup.config.ts`, `cli/src` entry points or the runner also run `npm run build`.
- Node engines unchanged: `"^22.23.0 || ^24.22.0 || >=26.12.0"`.
- Runtime `dependencies` stay exactly `@clack/prompts`, `commander`, `yaml`. miniflare is **not** a dependency or optionalDependency. It is an exact devDependency only (Task 11).
- Pinned miniflare: **`5.20261208.1`** (Task 11 explains the choice).
- Do not bump the version (stays `0.5.0`; the test "is version 0.5.0" stays) and do not tag. Release is separate.
- Never write more files into the user's site folder than today. `.femtocms/wrangler.json` goes away, and no `.wrangler/` appears.
- All user-facing text is English. Commit messages end with a blank line, then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- A3 is **exactly** the survey's first-batch item 3: `setSetting`, `requireRole`'s LEVEL map, `canSeeDrafts`, `assertCanUploadMedia`, `Prompter.confirm`, `d1Name`, `allowDraft`, `createEntry`'s `internal`, `assertRefs`' unused parameter, the `getEntryRecord` wrapper, `buildSite`, the status re-check in `buildListQuery` and the preview check in the cache. Not `clampInt`, not `Provisioned.site`, not the unused test imports.
- A5 is exactly `isObject`, the id regexes, `invalid()`, `r2Key` and the not-found errors. Not the MediaRow mapping.
- B3 needs no code: both preview paths (`/preview/:token` and `?preview=` through the embed) stay as they are.
- Out of scope (spec non-goals): F-2.7, F-2.8, an operation table, F-4.4, S-1, S-2, F-3.x splits, `scripts/build-worker.mjs`, `worker/vitest.config.ts`.

## Review Focus

1. **An existing 0.5.0 local site runs the new `dev`.** Its state has schema version 2 and `d1_migrations` rows for `0001_init.sql` and `0002_oauth.sql`. Expected: the short A4 message, with nothing applied or served. Tests: Task 11 "a 0.5.0 database stops before any migration" and Task 13 "dev stops on a mismatch result and leaves local.json as it was".
2. **`femtocms deploy` while `femtocms dev` is serving the same folder.** The local schema check must not try to bind the saved port. Test: Task 11 "check mode works while a server runs on the saved port".
3. **Folders with spaces or quotes** (the project, the state folder, the npx cache on Windows). The runner config travels on stdin as JSON, never through argv or a shell. Tests: Task 11 uses folders named with a space, and Task 12 "config reaches the runner on stdin intact" uses a path with `'` and a space.
4. **A stop signal for a background `femtocms dev`** (an AI agent sends SIGTERM). The runner and workerd must exit and free the port. Tests: Task 11 "SIGTERM stops the runner and frees the port" and Task 12 "a stop signal sent to femtocms is forwarded".
5. **A retried import or deploy transfer.** The media objects are already in R2, and the payload's `url` points elsewhere. The import must succeed without fetching anything. Test: Task 7 "a retried import finds the objects already in R2 and ignores the url".

---

### Task 1: Remove the 0.3/0.4 compatibility leftovers (A1)

**Files:**
- Modify: `cli/src/commands/check.ts:16-19, 70-71, 88, 94-98, 114-141, 341-346`
- Modify: `worker/src/public/embed.client.js:18-19, 207`
- Modify: `worker/src/core/transfer.ts:17-20, 31-32, 193, 301, 336, 581, 621`
- Modify: `cli/src/commands/deploy.ts:212-216` (`siteOf`)
- Modify: `docs/reference.md:374, 383`
- Test: `cli/test/check.test.ts`, `worker/test-dom/embed.test.ts`, `worker/test/transfer.test.ts`, `cli/test/deploy.test.ts`

**Interfaces:**
- Produces: `templateRefs(tags, from, to): Ref[]` (no `removed`). `Embed` has no `removed` field. `ExportData.users: ExportUser[]` and `ExportData.keys: ExportKey[]` are required.

- [ ] **Step 1: Delete the tests of removed behaviour**
  - `cli/test/check.test.ts`: the removed-template and removed-attribute tests (around 220-260).
  - `worker/test-dom/embed.test.ts`: the tests at 284 ("0.3 attributes … ignored"), 386 (`data-pager="pages"`) and 730 ("removed templates … are ignored"). In the test at 744, drop the `<template data-error>` child from the fixture.
  - `worker/test/transfer.test.ts`: "a 0.3.x export without users/keys/authorship imports as content only" (529) and the authorship-absent block at 339-343.
  - `cli/test/deploy.test.ts`: `describe("a saved site without its account id")` (837-855).

- [ ] **Step 2: Write the new failing tests**

```ts
// worker/test/transfer.test.ts
it("an export without users or keys is refused and nothing is written", async () => {
  const dump = await exportData(admin()); await wipe();
  delete (dump as Partial<ExportData>).users; delete (dump as Partial<ExportData>).keys;
  expect(await issuesOf(importData(admin(), { data: dump }))).toEqual(["users", "keys"]);
  expect(await count("collections")).toBe(0);
});
it("entries without createdBy / updatedBy import with both null", async () => {
  /* dump with one entry; delete e.createdBy, e.updatedBy; import */
  expect(await getEntryRecord(admin(), "news", id)).toMatchObject({ createdBy: null, updatedBy: null });
});
// cli/test/check.test.ts
it("a <template data-empty> inside a list is read as the item template, and no warning mentions femtocms 0.4.0", async () => {
  // page: <div data-femtocms="news"><template data-empty><p data-field="nope"></p></template></div> + embed.js
  // expect: the same unknown-field problem for "nope" that any item template gets; no message contains "removed in femtocms 0.4.0"
});
```

Use the file's existing helpers (`wipe`/`count`/`issuesOf`, or the equivalents the file defines).

- [ ] **Step 3: Run them and watch them fail**
Run: `npx vitest run worker/test/transfer.test.ts cli/test/check.test.ts`
Expected: FAIL. The missing users or keys import succeeds, `updatedBy` is the importer, and the template is skipped.

- [ ] **Step 4: Implement**
  - `check.ts`: delete `REMOVED_TEMPLATES`, `REMOVED_ATTRS`, `removedAttrs`, `Embed.removed` and the warning loop. In `templateRefs`, an item template is any top-level `<template>` without `data-each`, which is what embed.js reads.
  - `embed.client.js`: delete `REMOVED_TEMPLATES` and the skip at 207.
  - `transfer.ts`: `users` and `keys` must be arrays, else push `users must be an array` / `keys must be an array` (path `users` / `keys`, expected `array`). Entry `createdBy` and `updatedBy` become `?? null`. Delete `by` (581) and the 0.3 doc comments.
  - `siteOf`: delete the `d1Id` and `accountId` repair checks. Keep the `p.site` check and `checkName`.
  - `docs/reference.md`: delete "(A 0.3.x export has no users or keys.)" from 374. Rewrite the 383 bullet as: entries keep `createdBy`/`updatedBy` from the file, and missing ones are null. Add one sentence: `users` and `keys` must be present (every export has them), so a 0.3.x export is refused.

- [ ] **Step 5: Run the gate.** `npm run build:worker && npm run typecheck && npm test` must PASS.

- [ ] **Step 6: Commit** with `refactor: remove the 0.3/0.4 compatibility leftovers (A1)`.

---

### Task 2: Delete smoke.mjs and the worker's dead code (A2, A3 worker part)

**Files:**
- Delete: `scripts/smoke.mjs`
- Modify: `worker/src/core/context.ts:33-42, 57-62`, `worker/src/core/roles.ts:18-21`, `worker/src/core/access.ts:74-77`
- Modify: `worker/src/core/entries.ts:7, 73, 78-105, 126, 154, 230-248` (and the other `assertRefs` callers at 331, 362, 417, 442)
- Modify: `worker/src/core/preview.ts:59, 113, 133`, `worker/src/core/query.ts:1, 295, 330-336`, `worker/src/core/present.ts:5, 233`, `worker/src/http/cache.ts:24-34`
- Modify: every `requireRole(ctx, "admin")` caller: `collections.ts:48,83`, `trash.ts:59,69,139,179`, `users.ts:80,90,122,151`, `media-usage.ts:42`, `transfer.ts` (`exportData`, `importData`, `resetSite`), `http/routes.ts:153`
- Test: `worker/test/access.test.ts`, `worker/test/entries.test.ts`, `worker/test/preview.test.ts:82`, `worker/test/cache.test.ts:93-95`

**Interfaces:**
- Produces: `requireAdmin(ctx: Ctx): void`. Its texts are unchanged: public callers get `unauthorized` "Authentication required" (hint "Send the header Authorization: Bearer <API key>."), and other roles get `forbidden` "This operation requires the admin role" (hint "Ask an admin to do this.").
- Produces: `getEntryRecord(ctx: Ctx, collection: string, idOrSlug: string | null): Promise<EntryRecord>`, the former private `readEntry` without `opts`. `getSingle` calls it with `null`.
- Produces: `assertRefs(ctx: Ctx, refs: ValidateResult["refs"]): Promise<Issue[]>` and `createEntry(ctx, collection, input)`.
- Removed: `setSetting`, `requireRole`, `canSeeDrafts` (use `isStaff`), `assertCanUploadMedia`.

- [ ] **Step 1: Adapt the tests that name removed code**
  - `access.test.ts`: use `requireAdmin`. Delete the `anyKey: requireRole(ctx, "reader")` row and the `canSeeDrafts` line (76).
  - `entries.test.ts`: delete the test "even the read role cannot see drafts, unless allowDraft is set" (84-87) and the `allowDraft` assertion at 630.
  - `preview.test.ts:82`: replace `setSetting` with `env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(k, v).run()`.
  - `cache.test.ts`: delete the "a plain list carries ?preview=" assertions (93-95) and keep the entry-read assertion. See the ruling below.

- [ ] **Step 2: Implement the deletions.** Fold `visible()` into `canRead` at its call site. `buildListQuery` no longer re-checks `status`: `parseListParams` and the MCP zod enum already do. In `withPublicCache`, the condition becomes `ctx.role !== "public"`.
  *Ruling (cache):* `GET /api/<list>?preview=…` from a public caller now gets the public cache headers. The entry route returns before the cache when `?preview=` is present (routes.ts:281-292), so preview answers stay `private, no-store`. Record this in the release notes.

- [ ] **Step 3: Delete `scripts/smoke.mjs`.** Run `grep -rn smoke package.json scripts docs README.md .github`: there must be no hits.

- [ ] **Step 4: Run the gate.** `npm run build:worker && npm run typecheck && npm test` must PASS.

- [ ] **Step 5: Commit** with `refactor: remove dead worker code and scripts/smoke.mjs (A2, A3)`.

---

### Task 3: CLI dead code (A3 CLI part) and the reserved name `usage` (A7)

**Files:**
- Modify: `cli/src/commands/deploy.ts:26-64` (`Prompter`, `clackPrompter`), `:96-100` (`buildSite`), `:159-175` (`site` without `d1Name`)
- Modify: `cli/src/config.ts:11` (drop `d1Name` from `Profile.site`)
- Modify: `worker/src/core/ids.ts:6-8`
- Modify: `docs/reference.md:44`
- Test: `cli/test/deploy.test.ts` (the `SITE` fixture at 139, fake prompters), `worker/test/collections.test.ts`

**Interfaces:**
- Produces: `Prompter = { text; select; waitEnter }`, and `Profile.site = { workerName; d1Id; bucket; accountId }`. `deployWorker` receives `site` directly.

- [ ] **Step 1: Write the failing test**

```ts
// worker/test/collections.test.ts
it("usage is a reserved collection name: creating it gives validation_failed", async () => {
  expect(RESERVED_COLLECTION_NAMES).toContain("usage");
  await expect(createCollection(admin(), { name: "usage", fields: [{ name: "title", type: "text" }] }))
    .rejects.toMatchObject({ code: "validation_failed" });
});
```

- [ ] **Step 2: Run it.** `npx vitest run worker/test/collections.test.ts` must FAIL (the collection is created).
- [ ] **Step 3: Implement.** Add `"usage"` to `RESERVED_COLLECTION_NAMES`. Delete `confirm` from `Prompter` and `clackPrompter`, delete `buildSite`, and remove `d1Name` from `Site`/`Profile.site`. The local `d1Name` const in `provision` stays: it names the database for `ensureDatabase`. Remove `d1Name` from the `SITE` test fixture and from fake prompters. In the reference, add `usage` to the reserved list at 44.
- [ ] **Step 4: Run the gate.** It must PASS.
- [ ] **Step 5: Commit** with `refactor: drop Prompter.confirm, d1Name, buildSite; reserve "usage" (A3, A7)`.

---

### Task 4: One migration, schema version 3, a short mismatch message (A4)

**Files:**
- Modify: `worker/migrations/0001_init.sql`. Delete: `worker/migrations/0002_oauth.sql`
- Modify: `worker/src/core/schema.ts`, `worker/src/oauth/routes.ts:159, 179, 205`
- Modify: `cli/src/deploy/schema-check.ts:105-186`. Modify: `cli/src/commands/deploy.ts`: `ProvisionOpts.folder`, `provision:165`, `linkedFolder` (218-227, delete it), `runUpgrade` (`cwd` option, 236), `runDev:456`
- Modify: `cli/src/commands/deploy-local.ts:284-286` (the `assertSchemaCurrent` call and `folder` passed to `provision`)
- Modify: `docs/reference.md:184, 186, 397-424`
- Test: `worker/test/migrations.test.ts`, `worker/test/oauth.test.ts:335`, `cli/test/schema-check.test.ts`, `cli/test/deploy.test.ts` (493, 513, 528, 1200, 1215, 1222, 1505)

**Interfaces:**
- Produces: `SCHEMA_VERSION = 3` and `type SchemaState = "new" | "current" | "newer" | "mismatch"`. Under `schemaState`, version `"3"` is current, an integer above 3 is newer, and everything else that has an `entries` table is a mismatch (including `"1"` and `"2"`).
- Produces: `assertSchemaCurrent(state: SchemaState, where: "local" | "production", profile = ""): void` and `export function newerError(version: string | null): Error` (text unchanged). Removed: `SchemaNames`, `rebuildProcedure`, `kept`.

- [ ] **Step 1: Write the failing tests**

```ts
// worker/test/migrations.test.ts (replaces the 0001/0002 describes)
it("one migration: 0001 creates every table, oauth_codes has no user_id, keys has parent_key_id and client_id, schema_version is 3", async () => {
  expect(env.TEST_MIGRATIONS.map((m) => m.name)).toEqual(["0001_init.sql"]);
  // fresh database; pragma_table_info('oauth_codes') names = hash, parent_key_id, client_id, client_name, redirect_uri, code_challenge, expires_at
  // keys columns end with parent_key_id, client_id (nullable); index keys_parent on parent_key_id; schemaState(...) === "current"
});
it("schemaState: no entries table is new, 3 is current, a higher integer is newer, 1, 2 and anything else are a mismatch", () => {
  expect(SCHEMA_VERSION).toBe(3);
  for (const v of ["1", "2", "x", "0", "1.5", null]) expect(schemaState({ tables: ["entries", "settings"], version: v })).toBe("mismatch");
  expect(schemaState({ tables: ["entries"], version: "4" })).toBe("newer");
});
// cli/test/schema-check.test.ts
it("a mismatch throws the short message: export, rebuild, import, nothing changed", () => {
  expect(() => assertSchemaCurrent("mismatch", "local")).toThrow(LOCAL_MESSAGE);      // exact text below
  expect(() => assertSchemaCurrent("mismatch", "production", "cafe")).toThrow(PRODUCTION_MESSAGE);
  expect(() => assertSchemaCurrent("current", "local")).not.toThrow();
  expect(() => assertSchemaCurrent("new", "production", "x")).not.toThrow();
});
```

Exact messages (two lines each):

```text
The local database was made by an older femtocms (its schema is not version 3), so this version cannot use it. Nothing was changed.
To keep its content: export it with the femtocms version that made it, rebuild (femtocms dev --reset deletes the local database), then import the export with this version. See "Schema version" in docs/reference.md.
```
```text
The production database of "cafe" was made by an older femtocms (its schema is not version 3), so this version cannot use it. Nothing was changed.
To keep its content: export it with the femtocms version that made it, rebuild (femtocms --profile cafe destroy, then femtocms deploy --name cafe), then import the export with this version. See "Schema version" in docs/reference.md.
```

- [ ] **Step 2: Run them.** `npx vitest run worker/test/migrations.test.ts cli/test/schema-check.test.ts` must FAIL.
- [ ] **Step 3: Implement**
  - Fold `0002_oauth.sql` into `0001_init.sql`. `keys` gets `parent_key_id TEXT, client_id TEXT` as its last two columns, so the column order matches today's ALTERed table. Add `CREATE INDEX keys_parent ON keys(parent_key_id)`, and `oauth_codes` without `user_id`. The insert sets `schema_version` to `'3'`, and its comment says to keep it equal to `SCHEMA_VERSION`.
  - In `oauth/routes.ts`, drop `user_id` from the INSERT, the bind list, the row type and `RETURNING`.
  - Delete the rebuild generator. Callers pass `profile` only.
  - `deploy.test.ts`: test 493 becomes "a 0.5.0 production database (version 2) is refused with the short message and nothing is applied". Tests 513, 1200 and 1222 assert the new message. Delete 1215 ("migrates a version-1 local database") and 1505 (the "follow only the production procedure" text).
  - Delete the `rebuildProcedure` describe (142-215) and the `migratable` cases in `schema-check.test.ts`.
- [ ] **Step 4: Rewrite the reference section** "Schema version and the rebuild procedure" (397-424) as "## Schema version":
  - The version is in `settings.schema_version` (this release: `3`). `dev`, `deploy` and `upgrade` read it before changing anything: new or current continues, a newer integer says to update femtocms, and anything else (any older femtocms, 0.5.x included) stops, changes nothing and prints the short message.
  - Moving content from an older site:
    - Production: 1. export with the old version (`npx femtocms@<old> --profile <name> export --out <folder>`). 2. `femtocms --profile <name> destroy`. 3. `femtocms dev --reset` in the project folder (plain `dev` in a new folder), then with `dev` running `femtocms --local import <folder>`. 4. `femtocms deploy --name <name>`, which moves the local content into the new empty production.
    - Local only: export with the old version's `dev` running, `femtocms dev --reset`, then `femtocms --local import <folder>`.
  - Fix the links in rows 184 and 186 (`#schema-version`). Row 186 no longer says version 1 is migrated in place.
- [ ] **Step 5: Run the gate.** It must PASS.
- [ ] **Step 6: Commit** with `refactor!: fold migrations into 0001, schema version 3, short mismatch message (A4)`.

---

### Task 5: One home for duplicated helpers (A5)

**Files:**
- Modify: `worker/src/core/ids.ts`, `worker/src/core/errors.ts`
- Modify (switch to the shared helpers): `core/entries.ts:21,31-36,113`, `core/present.ts:45,54,56`, `core/transfer.ts:36-44`, `core/validate.ts:25-26,38`, `core/trash.ts:17,46`, `core/revisions.ts:96`, `core/collections.ts:22`, `core/users.ts:13`, `http/routes.ts:29,33,53`, `mcp/server.ts:44`, `public/preview-page.ts:7`, `cli/src/commands/content.ts:15`, `cli/src/config.ts:32`, `cli/src/deploy/local.ts:42`, `cli/src/deploy/schema-check.ts:57`, `cli/src/commands/admin.ts:172`
- Test: Create `worker/test/errors.test.ts`

**Interfaces:**
- Produces (`worker/src/core/ids.ts`, pure, CLI-importable): `isObject(v: unknown): v is Record<string, unknown>`, `MEDIA_ID_RE = /^m_[0-9a-z]{12}$/`, `ENTRY_ID_RE = /^e_[0-9a-z]{12}$/`.
- Produces (`worker/src/core/errors.ts`): `invalid(issues: Issue[], message = "Invalid input", hint?: string): FemtoError` (`validation_failed`), `entryNotFound(collection: string, idOrSlug: string): FemtoError` (message `Entry "<idOrSlug>" not found in collection "<collection>"`, hint `Call list_entries to see the existing entries.`), and `collectionNotFound(name: string): FemtoError` (message `Collection "<name>" not found`, hint `Call list_collections to see the existing collections.`).
- `r2Key` lives only in `core/media.ts`. `trash.ts` imports it.

- [ ] **Step 1: Write the test** `worker/test/errors.test.ts`, which pins the three helpers' code, status (422/404), message and hint as listed above. It also checks that `invalid([], "Invalid user", "h")` carries hint `h`.
- [ ] **Step 2: Run it.** `npx vitest run worker/test/errors.test.ts` must FAIL (not exported).
- [ ] **Step 3: Implement and switch every copy.** `users.ts` calls `invalid([{ path, message, ...extra }], "Invalid user", hint)`, and `mcp/server.ts` calls `invalid([{ path, message, expected, received }])`. `media.ts`'s local base64 `invalid()` (a `bad_request`) is a different error and stays. The embed's `ENTRY_ID_RE` stays because it is a browser script.
- [ ] **Step 4: Verify that one home is left.** `grep -rnE "const isObject|function isObject|function isRecord|const isRecord|_ID_RE = /\^[me]_" worker/src cli/src` must match only `core/ids.ts` and `public/embed.client.js`.
- [ ] **Step 5: Run the gate.** It must PASS, and existing error-text assertions in http/mcp/entries tests stay unchanged.
- [ ] **Step 6: Commit** with `refactor: one home for isObject, id regexes, invalid() and not-found errors (A5)`.

---

### Task 6: Remove the after/before cursors (B1)

**Files:**
- Modify: `worker/src/core/query.ts:7-18, 37, 53-54, 230-305, 307-367` (`ListParams.after/before`, `cursorClause`, `cursorLookup`, `orderSql`'s `reverse`, `ListQuery.reversed`, `buildListQuery`'s `cursorValues`, and the comments about cursors)
- Modify: `worker/src/core/entries.ts:110-143` (`listEntryRecords`)
- Modify: `worker/src/mcp/server.ts:260-276` (the `after`/`before` args and their `qs.set` lines)
- Modify: `cli/src/commands/content.ts:102-103, 132-133, 567-568`
- Modify: `docs/reference.md:199, 224`
- Test: `worker/test/query.test.ts` (39-40, 171-230), `worker/test/entries.test.ts` (cursor cases, e.g. 625), `worker/test/mcp.test.ts:183-184`, `worker/test/http.test.ts`, `cli/test/commands.test.ts:172-180`

**Interfaces:**
- Produces: `buildListQuery(collection: Collection, params: ListParams, role: Role, now: string): ListQuery` and `ListQuery = { sql; countSql; binds; limit; offset }`.

- [ ] **Step 1: Delete the cursor tests** listed above and write these:

```ts
// worker/test/http.test.ts
it("after and before are not list parameters any more: they are ignored like any unknown query parameter", async () => {
  const plain = await json(await call("GET", "/api/news"));
  const res = await call("GET", `/api/news?after=${plain.items[0].id}&before=x`);
  expect(res.status).toBe(200);
  expect(await json(res)).toEqual(plain);
});
// worker/test/mcp.test.ts
it("list_entries has no after or before argument", async () => {
  const tool = (await client.listTools()).tools.find((t) => t.name === "list_entries")!;
  expect(Object.keys(tool.inputSchema.properties!)).not.toContain("after");
  expect(Object.keys(tool.inputSchema.properties!)).not.toContain("before");
});
// cli/test/commands.test.ts
it("entries list has no --after or --before option", async () => {
  await expect(run("entries", "list", "news", "--after", "x")).rejects.toThrow(); // commander: unknown option
});
```

- [ ] **Step 2: Run them.** `npx vitest run worker/test/mcp.test.ts cli/test/commands.test.ts` must FAIL.
- [ ] **Step 3: Remove the cursors.** The `after`/`before` cases leave `parseListParams`, so the default branch ignores them. In the docs, drop `--after`/`--before` from row 199 and the `after` / `before` sentence from 224.
- [ ] **Step 4: Run the gate.** It must PASS.
- [ ] **Step 5: Commit** with `feat!: remove the after/before cursors from entry lists (B1)`.

---

### Task 7: Import takes media from uploaded files only (B2)

**Files:**
- Modify: `worker/src/core/transfer.ts`: the `fetchRemoteMedia` import (7), `PlannedMedia.url` (196), url validation (383-390, 395), the "not fetched" block (494-504), `storeMedia` (510-529, delete), and `importData` (563-575)
- Modify: `cli/src/commands/admin.ts:232-241` (comment, and drop `delete m.url`)
- Modify: `docs/reference.md:385`
- Test: `worker/test/transfer.test.ts`, `cli/test/commands.test.ts:690-713`

**Interfaces:**
- Produces: `PlannedMedia = { index: number; record: MediaRecord; inR2: boolean }`. `planImport` reports every media without an R2 object as `{ path: "media[<i>]", message: 'The file of media "<id>" (<filename>) is not uploaded. Upload the file first, then import again', expected: "an uploaded file" }` under the top-level message "Invalid import data. Nothing was written". The `url` field of a payload is never read. `exportData` still emits it.

- [ ] **Step 1: Write the failing tests.** Delete the tests that rely on the server fetching (the url-fetch case near 170-190 and the same-origin "no fetch needed" case at 310). Change expectations at 252-264 and 591-599 to the new path and message (no `media[0].url` issue).

```ts
it("a media record whose file is not uploaded fails, naming the media id and file name; fetch is never called", async () => {
  const spy = vi.spyOn(globalThis, "fetch");
  /* export with one media; wipe D1 and R2; import (its url points at https://cms.test/...) */
  const e = await caught(importData(admin(), { data: dump }));
  expect(e.issues).toEqual([expect.objectContaining({ path: "media[0]", message: expect.stringContaining(`"${media.id}" (cover.png)`) })]);
  expect(e.issues[0].message).toContain("Upload the file first");
  expect(spy).not.toHaveBeenCalled(); expect(await count("media")).toBe(0);
});
it("a retried import finds the objects already in R2 and ignores the url (any scheme), without fetching", async () => {
  // objects put in R2 under media/<id>; dump.media[0].url = "ftp://elsewhere/x" ; import succeeds; spy not called; size comes from R2
});
```

- [ ] **Step 2: Run them.** `npx vitest run worker/test/transfer.test.ts` must FAIL.
- [ ] **Step 3: Implement.** Every planned media needs `sizes.get(id) !== undefined`, otherwise push the issue above. `importData` becomes plan, then `writeImport`, with the same cleanup (`removeImportedObjects`) on failure.
  - In the CLI, the comment becomes "no local file: the server refuses it unless the file is already uploaded". Drop `delete m.url`. Update `commands.test.ts:711` to expect the media record sent unchanged (url kept), and 712 stays.
  - Docs (385): media files come only from the export's `media/` folder (or files already uploaded). A media record without one fails the import with its id and file name. `url` in `data.json` is not used by import.
- [ ] **Step 4: Run the gate.** It must PASS, and `upload_media` / `media upload --url` tests are untouched.
- [ ] **Step 5: Commit** with `feat!: import uploads media from local files only (B2)`.

---

### Task 8: Front-door moves into core, part 1 (A6: F-2.1, F-2.2, F-2.3, F-2.5)

**Files:**
- Modify: `worker/src/core/present.ts` (add `entryOut`, `readCollectionEntries`), `worker/src/core/query.ts` (add `listParamsFrom`)
- Modify: `worker/src/http/routes.ts` (writes at 263, 273, 306, 321, 328, 336, 350; GET `/:c` at 240-253; optional bodies at 168-169, 213-214, 233-234, 318-319, 356-357)
- Modify: `worker/src/mcp/server.ts` (writes at 309, 336, 353, 375, 392, 401, 433; `list_entries` 268-289)
- Modify: `cli/src/commands/content.ts:143-150` (`entriesGet`)
- Test: `worker/test/http.test.ts`, `worker/test/mcp.test.ts`, `worker/test/query.test.ts`, `cli/test/commands.test.ts`

**Interfaces:**
- Produces: `entryOut(ctx: Ctx, collection: string, record: EntryRecord): Promise<ApiEntry>`, which is `presentEntry(ctx, await getCollection(ctx, collection), record, {})`.
- Produces: `readCollectionEntries(ctx: Ctx, collection: string, params: ListParams): Promise<ApiEntry | (Omit<ListResult, "items"> & { items: ApiEntry[] })>`. A single collection gives its entry, and a list collection gives the presented page.
- Produces: `listParamsFrom(input: { limit?: number; offset?: number; sort?: string; filter?: Record<string, string | Record<string, string>>; fields?: string[]; expand?: string[]; status?: ListStatus }): ListParams`.
- Produces (routes.ts, private): `optionalJson(c: C): Promise<Record<string, unknown>>`. An empty or whitespace body gives `{}`, and anything else goes through `jsonObject`.

- [ ] **Step 1: Pin today's behaviour first.** Add these characterization tests and run them on the unchanged code. They must PASS before anything moves. Only add the ones the files do not already have.
  - `http.test.ts` `describe("front-door results (0.5.0 behaviour)")`:
    - `POST /api/news` gives 201 and an entry (`id`, `status: "draft"`, `data`).
    - `PUT /api/site` (single) gives 200 entry, twice.
    - `PATCH`, `POST …/publish` with an empty body and with `{publishedAt}`, `POST …/unpublish`, and `POST`/`DELETE …/review` each give 200 with the entry.
    - `POST …/revisions/:rid/restore` gives 200 entry.
    - `GET /api/site` gives an entry (has `data`, no `items`), and `GET /api/news` gives the keys `items,total,limit,offset`.
    - Empty or whitespace bodies on `POST /api/media/prune` (200), `POST /api/users/:u/keys` (201), `POST /api/reset` (400 `confirmation_required`) and `POST …/preview` (200).
    - The body `[]` on `POST …/publish` gives 400 `bad_request` "Request body must be a JSON object".
  - `mcp.test.ts`: `list_entries` on a single collection returns the entry, and `create_entry` on a single collection puts it.
  - `query.test.ts` oracle. Copy today's `list_entries` query-string conversion (`server.ts:268-282`) into the test as `viaQueryString(args)`. Assert `listParamsFrom(a)` equals `parseListParams(viaQueryString(a))` for these inputs: `{}`, `{limit: 5, offset: 2, sort: "-title"}`, `{fields: ["title", " body ", ""]}`, `{expand: ["a,b"]}`, `{status: "pending"}`, `{filter: {title: "x", price: {gte: "1", lt: "9"}}}` and `{filter: {title: {}}}`. Mark it FAIL-until-Step-3 (the function does not exist yet).
  - `commands.test.ts`: change the `entries get <single>` test to expect exactly one request (`GET /api/site`). Add one for a list without id: one request, then throws `The collection "news" is a list collection. Give the entry id or slug`. This is the F-2.2 exception, so it is expected to fail now.

- [ ] **Step 2: Run them.** `npx vitest run worker/test/http.test.ts worker/test/mcp.test.ts`: the new characterization tests must PASS. `npx vitest run worker/test/query.test.ts cli/test/commands.test.ts`: the oracle and one-request tests must FAIL.

- [ ] **Step 3: Implement**
  - The 14 present-after-write copies become `entryOut`.
  - `GET /:c` and `list_entries` use `readCollectionEntries`.
  - `list_entries` builds its params with `listParamsFrom(args)`. That function normalizes `fields`/`expand` with the same `csv` trimming and drops a filter field whose operator object is empty, so the oracle holds.
  - The five optional-body copies become `optionalJson(c)`.
  - `entriesGet` without an id does one `GET /api/<c>`. When the answer has an `items` array, it throws the same message as today.

- [ ] **Step 4: Run the gate.** It must PASS, and the Step 1 characterization tests are unchanged.
- [ ] **Step 5: Commit** with `refactor: entryOut, readCollectionEntries, listParamsFrom, optionalJson (A6 part 1)`.

---

### Task 9: Front-door moves into core, part 2 (A6: F-2.4, F-2.6)

**Files:**
- Modify: `worker/src/core/preview.ts:55-65` (`createPreviewUrl` validates the TTL)
- Modify: `worker/src/http/routes.ts:353-366`, `worker/src/mcp/server.ts:448-451`
- Modify: `worker/src/mcp/server.ts:47-161` (one `instructions(ctx)` builder)
- Modify: `cli/src/commands/content.ts:28-30, 45-55` (`FIELD_TYPES`), `:322-329, 347` (`MIME_BY_EXT`, `mimeFromPath`), `:400-410` (`previewCmd`)
- Create: `worker/test/fixtures/mcp-instructions-0.5.ts`
- Test: `worker/test/mcp.test.ts`, `worker/test/http.test.ts`, `worker/test/preview.test.ts`, `cli/test/commands.test.ts:147, 514-520`

**Interfaces:**
- Produces: `createPreviewUrl(ctx: Ctx, collection: string, idOrSlug: string, opts?: { ttlSeconds?: unknown }): Promise<{ url; token; expiresAt }>`. Order: `assertStaff`, then the TTL check, then the entry lookup. The TTL error is `invalid([{ path: "ttlSeconds", message: \`ttlSeconds must be an integer from 1 to ${MAX_PREVIEW_TTL_SECONDS} (seconds)\`, expected: \`integer 1..${MAX_PREVIEW_TTL_SECONDS}\`, received }])`, the same as today's two copies.
- Produces: `instructions(ctx: Ctx): string`, one builder with role conditions whose output is **byte-identical** to 0.5.0 for admin, editor and contributor.
- *Ruling (F-2.4 upload source):* the "url xor base64" and "filename with base64" checks stay in each door. Today HTTP lets `url` win over `base64` and answers `validation_failed` for a missing filename, while MCP answers `bad_request` for both. One core rule would change a status code, which the anti-goal forbids. The CLI's "path xor --url" is argument parsing, not a copy of a server rule, so it stays.

- [ ] **Step 1: Write the characterization oracle.** Copy `COMMON_NOTES`, the `STEP_*` constants, `REVISIONS`, `ADMIN_ONLY`, `header`, `adminInstructions`, `editorInstructions` and `contributorInstructions` verbatim from `mcp/server.ts:47-157` into `worker/test/fixtures/mcp-instructions-0.5.ts` as `instructions05(ctx)`. Then add `it("instructions are byte-identical to 0.5.0 for admin, editor and contributor")` in `mcp.test.ts`: `client.getInstructions()` equals `instructions05(ctxOf(role))` for each role. Run it: it must PASS on the unchanged code.
- [ ] **Step 2: Write the failing CLI tests.** Replace the "fails before any request" TTL test (514) with "preview --ttl sends what was typed and shows the server's error": `--ttl 0` sends `{ttlSeconds: 0}`, `--ttl abc` sends `{ttlSeconds: "abc"}`, and a 422 from the fake server is thrown. Add "an unknown --field type is sent to the server and its validation error is shown". The format check `name:type[:required]` still fails before any request. Add "media upload sends the file part without a client-side MIME table": the `file` entry's type is `""`, and the server derives the type from the file name. `normalizeMime` already treats `application/octet-stream` as unknown, so the stored type is unchanged. Run them: they must FAIL.
- [ ] **Step 3: Implement.** Move the TTL check into core and delete both door copies. MCP's `invalid` import goes if it becomes unused. Delete the CLI copies (`FIELD_TYPES`, `MIME_BY_EXT`/`mimeFromPath`, `MAX_PREVIEW_TTL_SECONDS`). `previewCmd` sends `ttlSeconds: /^\d+$/.test(ttl) ? Number(ttl) : ttl`. Rewrite the three instruction functions as one builder.
- [ ] **Step 4: Run the gate.** It must PASS, including the Step 1 oracle and every existing instructions test in `mcp.test.ts` (490-710).
- [ ] **Step 5: Commit** with `refactor: TTL check in core, one MCP instructions builder, no CLI copies of server tables (A6 part 2)`.

---

### Task 10: The embed has one render system (B4)

**Files:**
- Modify: `worker/src/public/embed.client.js:358-391` (`renderField` goes), `:401-428` (`appendItems`), `:510-546` (`renderEntry`)
- Modify: `docs/reference.md:298, 309` (embed docs: the default markup and its differences)
- Test: `worker/test-dom/embed.test.ts`

**Interfaces:**
- Produces (inside the IIFE): `defaultTemplate(el, item, kind)`, where `kind` is `"list"` or `"entry"` and the result is an `HTMLTemplateElement`. It builds the built-in markup for one entry as a `<template>`, using `document.createElement`/`setAttribute` and never `innerHTML` with data. That template then goes through `stamp()`/`fill()` like a user template.
  - Node choice per field reads `lookup(item, name)`, by today's rules. A built-in date with a valid date string becomes `<time class="fcms-date" data-field>`. A non-empty string or number becomes `<span class="fcms-title">` for `title`, else `<span class="fcms-field fcms-field-<cls>">`. A media value becomes `<img class="fcms-image" data-field>`. Anything else gives no node.
  - The list root is `<li class="fcms-item">`. When `data-href` is present and `hrefFrom(tpl, item)` is non-empty, the root holds `<a class="fcms-link" data-href="…">`, and an unsafe URL still gives no link.
  - The entry root is `<article class="fcms-entry">`. Rendered Markdown becomes `<div class="fcms-body fcms-field-<cls>" data-field>`, and a non-empty `title` becomes `<h1 class="fcms-title" data-field="title">`. The default fields are unchanged (`title`, `publishedAt`, every image field, every Markdown field).
- `renderList` keeps `ul.fcms-list` for the default and `.fcms-items` for a user template. `expandsOf` is not applied to the default.

- [ ] **Step 1: Pin today's default HTML.** Add two characterization tests and run them on the unchanged script. They must PASS.

```ts
it("default list markup (0.5.0)", async () => {
  document.body.innerHTML = `<div data-femtocms="news" data-locale="en-US" data-href="/news/{slug}" data-fields="publishedAt,title,price,cover,flag,tags"></div>`;
  mockItems([entry({ data: { title: "T", price: 42, flag: true, tags: ["a"], cover: { url: "https://cms.test/media/m_1/a.png", alt: "A", width: 10, height: 20 } } })]);
  load(); await win.femtocms.refresh();
  const d = new Date("2026-11-26T00:00:00.000Z").toLocaleDateString("en-US");
  expect(document.querySelector("[data-femtocms]").innerHTML).toBe(
    `<ul class="fcms-list"><li class="fcms-item"><a class="fcms-link" href="/news/a"><time class="fcms-date" datetime="2026-11-26T00:00:00.000Z">${d}</time>` +
    `<span class="fcms-title">T</span><span class="fcms-field fcms-field-price">42</span><img class="fcms-image" src="https://cms.test/media/m_1/a.png" alt="A" loading="lazy"></a></li></ul>`);
});
it("default entry markup (0.5.0)", async () => { /* detail entry with title, cover (width/height), body html; exact innerHTML of the element */ });
```

- [ ] **Step 2: Implement `defaultTemplate`** and route `appendItems` and `renderEntry` through `stamp(tpl || defaultTemplate(el, item, kind), item, { locale })`. Delete `renderField` and the built-in branches.
- [ ] **Step 3: Update the expectations** in the two Step 1 tests, changing only these listed differences:
  - (a) Default nodes carry `data-field="<name>"`, and the link carries `data-href` with the raw `data-href` value.
  - (b) Images get `width` and `height` when the media has them.
  - (c) `data-fields` may name `id`, `slug` or `status` and now shows them; before, nothing was shown, because these names are reserved field names.

  `flag` (boolean) and `tags` (array) still render nothing in the default list. Drop the `bad name!` assertion in the test at 66: real field names always match `[A-Za-z][A-Za-z0-9_]*`. Update other DOM assertions only where they read these attributes.
- [ ] **Step 4: Update the docs.** In the embed docs (298), say that the built-in markup is a default template, so its elements carry `data-field`, and that images get `width`/`height`. Copy the three differences into a scratch note for Task 14.
- [ ] **Step 5: Run the gate.** It must PASS, and `node scripts/minify-embed.mjs` still runs inside `build:worker`.
- [ ] **Step 6: Commit** with `refactor: embed built-in markup is a default template (B4)`.

---

### Task 11: The local runner on a pinned miniflare (C2, C3, C5; part of C8)

**Pin choice.** The spike ran npx delivery with `5.20261208.1`, and the repo's own copy is `5.20261118.0-beta`. `npm view miniflare version` reports `5.20261208.1` today (`latest`, published 2026-12-10, a stable release, used by wrangler 4.173.1 and cf 1.1.0). **Pin `5.20261208.1`.** No stable 5.x release is older than 7 days today, so users with `min-release-age` get the npx hint and can use `FEMTOCMS_MINIFLARE`. The integration test needs the pin installed, so **add `"miniflare": "5.20261208.1"` (exact) to devDependencies**. npm nests the beta under `@cloudflare/vitest-plugin`/`wrangler`, and the worker test pool keeps using it.

**Files:**
- Create: `cli/src/local-runner.ts` (entry, about 120 lines), `cli/src/deploy/split-sql.ts`
- Modify: `cli/src/deploy/site-config.ts` (add `MINIFLARE_VERSION`; `bundledPaths()` adds `runner`), `tsup.config.ts` (second entry, `miniflare` external), `package.json` + `package-lock.json` (devDependency)
- Test: Create `cli/test/split-sql.test.ts`, `cli/test/local-runner.test.ts`. Modify `cli/test/deploy.test.ts:924` (miniflare is not a runtime dependency).

**Interfaces:**
- Produces (`site-config.ts`): `MINIFLARE_VERSION = "5.20261208.1"` and `bundledPaths(): { main; migrationsDir; runner }`, where `runner = <root>/dist/cli/local-runner.js`.
- Produces (`split-sql.ts`): `splitSql(sql: string): string[]`. It splits on `;` outside quotes (`'`, `"`, backtick, with doubled-quote escapes) and outside `--` and `/* */` comments. Statements are trimmed and empty ones dropped.
- Produces (`local-runner.ts`, exported types only; CLI code uses `import type`):

```ts
export interface RunnerConfig {
  mode: "check" | "serve";
  main: string; migrationsDir: string;
  state: string;      // <.femtocms>/state; the runner persists to <state>/v3
  d1Id: string; port: number; // check mode ignores port and binds 127.0.0.1:0
  key: string;        // serve: the owner key to keep if it is still an active owner key
}
export type RunnerResult =
  | { femtocmsLocal: 1; schema: SchemaState; version: string | null }                                      // check, or serve stopped by the schema check
  | { femtocmsLocal: 1; schema: "new" | "current"; version: string | null; key: string; keyIsNew: boolean }; // serve, ready
```

- Runner protocol:
  1. Read the config JSON from **stdin** to EOF.
  2. Load miniflare: `FEMTOCMS_MINIFLARE` (a package folder) first, else the `_npx/<hash>/node_modules/.bin` PATH entry, as in the spike's `loadMiniflare`. Otherwise exit 1 with `miniflare was not found. femtocms dev runs it with npx; to use an installed copy, set FEMTOCMS_MINIFLARE to its package folder`.
  3. Build `new Miniflare(convertV4MiniflareOptions({...}))` with `host: "127.0.0.1"`, `port` (`0` in check mode), `resourcePersistencePath: join(state, "v3")`, `cf: false`, `logRequests` (serve only), and a `Log` subclass that writes to **stderr** (`protected log(message)`). The one worker gets `name: "femtocms-local"`, `rootPath: dirname(main)`, `modules: true`, `scriptPath: main`, `COMPATIBILITY_DATE`/`COMPATIBILITY_FLAGS` from site-config, `d1Databases: { DB: { id: d1Id } }`, `r2Buckets: { MEDIA: { id: "femtocms-local" } }` and `bindings: { SITE_NAME: "local" }`.
  4. Read the table names from `sqlite_master` and `settings.schema_version`, then compute `schemaState`.
  5. In check mode, or when the state is not `new`/`current`: write the result line, `dispose()` and exit 0, so **nothing is migrated**.
  6. Otherwise apply each new `migrationsDir/*.sql` file (sorted). Each file is one `db.batch` of `splitSql(file)` plus `INSERT INTO d1_migrations (name) VALUES (?)`, after `CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`. Log `Applied migration <name>` to stderr.
  7. Run `bootstrapSql(key, now)` (split, batch). If `SELECT 1 FROM keys WHERE hash = ? AND user_id = 'u_owner' AND revoked_at IS NULL` finds nothing, generate a new key with `generateKey()`, bootstrap it and set `keyIsNew: true`.
  8. Write **one** JSON line to stdout, then serve until SIGINT/SIGTERM/SIGHUP, which run `dispose()` and exit 0. Errors go to stderr with exit 1. Nothing else is ever written to stdout.

- [ ] **Step 1: Write the failing tests**

```ts
// cli/test/split-sql.test.ts
it("splits the real 0001_init.sql into one statement per CREATE/INSERT, with no comment left", () => {
  const sql = readFileSync(join(bundledPaths().migrationsDir, "0001_init.sql"), "utf8");
  const expected = sql.split("\n").filter((l) => /^(CREATE|INSERT|ALTER|UPDATE)\b/.test(l)).length;
  const parts = splitSql(sql);
  expect(parts).toHaveLength(expected);
  for (const p of parts) expect(p).not.toMatch(/^--|;$/);
});
it("keeps ; inside quotes and drops comments", () => {
  expect(splitSql("INSERT INTO t VALUES ('a;b', \"c;d\", 'it''s'); -- x; y\n/* ; */ SELECT 1;")).toEqual(["INSERT INTO t VALUES ('a;b', \"c;d\", 'it''s')", "SELECT 1"]);
});
it("no migration file has a trigger (the splitter does not handle BEGIN...END)", () => {
  for (const f of readdirSync(bundledPaths().migrationsDir)) expect(readFileSync(join(bundledPaths().migrationsDir, f), "utf8")).not.toMatch(/CREATE\s+TRIGGER/i);
});
```

`cli/test/local-runner.test.ts` (`describe(…, { timeout: 60_000 })`). `beforeAll` bundles the runner with esbuild into a temp folder: `build({ entryPoints: ["cli/src/local-runner.ts"], bundle: true, platform: "node", format: "esm", target: "node22", external: ["miniflare"], outfile })`. Each run spawns `process.execPath [outfile]` with `cwd` = a fresh temp dir named with a space and `env.FEMTOCMS_MINIFLARE = <repo>/node_modules/miniflare`, writes the config to stdin, and reads the first stdout line. It uses `bundledPaths().main` (the suite already needs `npm run build:worker`, like `build-output.test.ts:54`) and a free port from `net`. Tests:
1. "serves the bundled Worker from an unrelated cwd, applies the migration and keeps the given key". The result is `{ schema: "new", version: null, key: K, keyIsNew: false }`. `GET /` returns 200 with `name: "femtocms"`, and `GET /api/me` with `K` returns `user.id === "u_owner"`. The cwd stays empty (no `.wrangler`).
2. "SIGTERM stops the runner and frees the port": exit code 0 within 10 s, and the next `fetch` is refused.
3. "a second serve reads the same state: current, version 3, nothing applied twice, same key". Before stopping run 1, create user `taro` and a key `K3` through the API.
4. "a key that is not an active owner key is replaced". Serve with `K3`: `keyIsNew: true`, the new key differs from `K3`, and `/api/me` with it is the owner.
5. "check mode works while a server runs on the saved port". With serve running on port P, check with `port: P` reports `{ schema: "current", version: "3" }` and exits 0, and the server still answers.
6. "a 0.5.0 database stops before any migration". Seed a fresh state with the test's own `Miniflare` (a one-line module worker, same `d1Id`/persist path): an `entries` table, `settings` with `schema_version = '2'` and `d1_migrations` rows `0001_init.sql`/`0002_oauth.sql`. Then serve. The result is `{ schema: "mismatch", version: "2" }` with no `key`, exit 0. On reopening, `d1_migrations` still holds exactly those two rows and there is no `oauth_codes` table.
7. "the pin": `MINIFLARE_VERSION` equals `package.json` `devDependencies.miniflare` and `node_modules/miniflare/package.json` `version`. Also, `workerd` resolved from miniflare's own folder (`createRequire(require.resolve("miniflare/package.json")).resolve("workerd")`) has a `compatibilityDate >= COMPATIBILITY_DATE`.

- [ ] **Step 2: Run them.** `npx vitest run cli/test/split-sql.test.ts cli/test/local-runner.test.ts` must FAIL (modules missing).
- [ ] **Step 3: Implement.** Write `split-sql.ts`, `local-runner.ts` (it imports `schemaState`/`SCHEMA_VERSION` from `worker/src/core/schema`, `bootstrapSql`/`generateKey`/`hashKey` from `worker/src/core/key-format` and the constants from `site-config`), the tsup entry `"cli/local-runner": "cli/src/local-runner.ts"` with `external: [...Object.keys(pkg.dependencies), "miniflare"]`, the devDependency (`npm install -D -E miniflare@5.20261208.1`), and miniflare in the runtime-dependency check at `deploy.test.ts:924`.
- [ ] **Step 4: Run the tests.** `npx vitest run cli/test/split-sql.test.ts cli/test/local-runner.test.ts` must PASS. `npm ls miniflare` shows `5.20261208.1` at the top level.
- [ ] **Step 5: Run the gate plus the build.** `npm run build:worker && npm run typecheck && npm test && npm run build && ls dist/cli/local-runner.js` must PASS.
- [ ] **Step 6: Commit** with `feat: local runner on miniflare 5.20261208.1 (not wired yet)`.

---

### Task 12: Starting the runner from the CLI (C1, C4 groundwork)

**Files:**
- Create: `cli/src/deploy/local-server.ts`
- Modify: `cli/src/deploy/tools.ts` (add `miniflareSpec`; `npxFailureHint` also takes `"miniflare"`). The wrangler entries are removed in Task 13.
- Test: Create `cli/test/local-server.test.ts`. Modify `cli/test/tools.test.ts` (add the miniflare cases).

**Interfaces:**
- Consumes: `RunnerConfig`, `RunnerResult` (Task 11, `import type`), `MINIFLARE_VERSION`, `bundledPaths().runner`.
- Produces (`tools.ts`): `miniflareSpec(runner: string, env: NodeJS.ProcessEnv = process.env): ToolSpec`. When `FEMTOCMS_MINIFLARE` is set (after trim), it gives `{ command: process.execPath, args: [runner] }` (the runner reads the variable itself). Otherwise it gives `{ command: npx.command, args: [...npx.args, "-y", "-p", "miniflare@5.20261208.1", process.execPath, runner] }`. No shell is involved.
- Produces: the hint for miniflare, `npx could not fetch miniflare@5.20261208.1 (npm may be holding back recent releases with min-release-age). Install it once with \`npm i -g miniflare@5.20261208.1\` and set FEMTOCMS_MINIFLARE to its package folder.` The cf hint is unchanged.
- Produces (`local-server.ts`):

```ts
export interface LocalRun { result: RunnerResult; /** exit code; 0 after stop() or a forwarded stop signal */ exited: Promise<number>; stop(): Promise<void> }
export type LocalStarter = (config: RunnerConfig, opts: { cwd: string; foreground: boolean }) => Promise<LocalRun>;
export function localStarter(deps?: { spec?: ToolSpec; env?: NodeJS.ProcessEnv }): LocalStarter;
export function runnerConfig(dir: string, state: LocalState, mode: "check" | "serve"): RunnerConfig; // main/migrationsDir from bundledPaths(), state = stateDir(dir)
```

  The starter spawns `spec` (default `miniflareSpec(bundledPaths().runner, env)`) with `stdio: ["pipe", "pipe", "pipe"]` and `cwd`, writes `JSON.stringify(config)` to stdin and ends it.
  - It resolves on the first stdout line that parses to an object with `femtocmsLocal === 1`.
  - Runner output: in `foreground`, all other output goes to `process.stderr` and SIGINT/SIGTERM/SIGHUP are forwarded to the child, which counts as a normal stop (0), as `toolRunner`'s `stopOnSignal` does. In background, a 4000-char tail is kept.
  - If the runner exits before a result, it rejects with `The local server stopped before it was ready (exit code <n>). End of its output:\n<last 15 lines>`, plus `\n<hint>` when `npxFailureHint(…, "miniflare")` matches.
  - `stop()` sends SIGTERM and then SIGKILL after 5 s (from `wranglerStarter`).

- [ ] **Step 1: Write the failing tests.** `local-server.test.ts` uses a fake runner: a node script written to a temp dir and run via `localStarter({ spec: { command: process.execPath, args: [fake] } })`. The script reads stdin, writes `seen` into its cwd, prints noise to stderr, prints `{"femtocmsLocal":1,"schema":"current","version":"3","key":<config.key>,"keyIsNew":false,"state":<config.state>}`, and waits for SIGTERM (then exits 0). A variant exits 3 after printing `npm error code ETARGET`.
  - "resolves with the result line; the config reaches the runner on stdin intact": `state` is a path containing `it's a dir`, and `seen` exists in `cwd`.
  - "stop() ends it and exited resolves 0".
  - "a runner that exits before its result rejects with the end of its output and the miniflare npx hint".
  - "a stop signal sent to femtocms is forwarded (foreground)": `process.emit("SIGTERM", "SIGTERM")`, then `exited` resolves 0.
  - `tools.test.ts`: "miniflareSpec: FEMTOCMS_MINIFLARE runs the runner with this node" and "without it, npx -y -p miniflare@5.20261208.1 <node> <runner>"; `npxFailureHint(refused, "miniflare")` gives the text above.
- [ ] **Step 2: Run them.** `npx vitest run cli/test/local-server.test.ts cli/test/tools.test.ts` must FAIL.
- [ ] **Step 3: Implement** `local-server.ts` and the `tools.ts` additions. Leave `ToolName`, `TOOLS.wrangler` and `FEMTOCMS_WRANGLER` as they are: `deploy.ts:550` and `deploy-local.ts:139` still use them until Task 13.
- [ ] **Step 4: Run the gate.** It must PASS.
- [ ] **Step 5: Commit** with `feat: start the local runner (miniflareSpec, localStarter)`.

---

### Task 13: dev and deploy use the runner, wrangler is gone (C1, C4, C6, C7, C8)

**Files:**
- Modify: `cli/src/commands/deploy.ts`: `wranglerDevArgs` (377-380, delete), `DevOpts` (382-410), `runDev` (423-500), the `dev`/`deploy` command wiring (539-572), imports
- Modify: `cli/src/commands/deploy-local.ts`: `StartLocal`, `DeployOpts.startLocal`, `wranglerStarter` (133-182, delete), `transfer` (215-251), `runDeploy:284-286`
- Modify: `cli/src/deploy/local.ts` (`writeDevConfig` 97-115 deleted; wrangler comments at 10 and 92), `cli/src/deploy/schema-check.ts` (`SchemaWhere` and the local scope go; `readSchemaState(run, d1Id)` is remote only; `queryRows` becomes private without `scope`), `cli/src/deploy/tools.ts` (`ToolName = "cf"`; `TOOLS.wrangler`, `FEMTOCMS_WRANGLER` and the wrangler wording in comments go; `npxFailureHint(r, "cf" | "miniflare")`), `tsup.config.ts` comment
- Modify: `README.md:39`, `docs/reference.md:8-10, 441` (and `FEMTOCMS_MINIFLARE`)
- Test: `cli/test/deploy.test.ts` (the `dev`, `dev schema check and --reset` and `deploy` describes), `cli/test/local.test.ts:123-139` (delete), `cli/test/schema-check.test.ts` (the local-scope cases at 42-50 and 134-140), `cli/test/tools.test.ts` (delete the wrangler cases at 23-48)

**Interfaces:**
- Consumes: `LocalStarter`, `localStarter()`, `runnerConfig()` (Task 12), `assertSchemaCurrent`, `newerError` (Task 4).
- Produces: `DevOpts = { cwd; port?; log; showSummary?; onReady?; reset?; fetch?; local: LocalStarter }` (no `cf`, `wrangler`, `serve` or `serverOutputToStderr`).
- Produces: `DeployOpts` with `local: LocalStarter` in place of `startLocal`. `cf` stays for remote work only.
- `runDev` order:
  1. Port check, `ensureLocalDir` and the reset refusal stay as today. Build `state` as today.
  2. On reset, write `local.json` and delete the state folder.
  3. `rmSync(join(dir, "wrangler.json"), { force: true })`.
  4. Log `Starting the local server (Ctrl-C to stop)`.
  5. `run = await opts.local(runnerConfig(dir, state, "serve"), { cwd: dir, foreground: true })`.
  6. If `!("key" in run.result)`: `newer` throws `newerError(version)`, otherwise `assertSchemaCurrent(schema, "local", state.production ?? "")`.
  7. `keyIsNew` logs `Issued a new owner key (the saved one no longer works).`
  8. Write `local.json` when new or changed (first run: only now).
  9. Summary, then `onReady`.
  10. `await run.exited`. A non-zero code throws `The local server exited with code <n>`.
- `runDeploy`: the local check is `opts.local(runnerConfig(dir, state, "check"), { cwd: dir, foreground: false })`, followed by the same assert before any Cloudflare call.
- `transfer`: when nothing answers at the local URL, run `opts.local(runnerConfig(dir, state, "serve"), { cwd: dir, foreground: false })`. Export with `run.result.key`, and if it differs from `state.key`, write it to `local.json` as `runDev` did. `dropKey` with that key, then `stop()`.

- [ ] **Step 1: Rewrite the tests against a fake starter.** In `deploy.test.ts`, replace the cf/wrangler fakes in the dev and transfer tests with `fakeLocal(results)`, which records `(config, opts)` and returns scripted `LocalRun`s. Keep every behaviour test and rename where it says wrangler:
  - First run: `local.json` is written only after a ready result, with port 8787 and the key from the result. The config is `mode: "serve"`, `state = <dir>/state`, the same `d1Id`, `cwd = .femtocms`, `foreground: true`.
  - A second run reuses the id/key/port. `--port` is saved. A port outside 1-65535 is rejected before the starter runs.
  - A runner that rejects on a first run leaves no `local.json`.
  - `keyIsNew` rewrites `local.json` and logs the line.
  - A saved key that is not in the 0.4.0 format gets a fresh key before the runner starts.
  - "dev stops on a mismatch result and leaves local.json as it was" (Review Focus 1) gives the A4 local message, and a `newer` result gives the update message.
  - The `--reset` cases stay. In "--reset goes ahead when something else answers on the port", the runner will report the port is taken.
  - "a stale .femtocms/wrangler.json is deleted and no wrangler.json is written".
  - "the summary and onReady come once the runner is ready".
  - "a non-zero exit after ready throws 'The local server exited with code 1'".
  - `DevOpts` has no `cf` option (enforced by typecheck), so `dev` never resolves cf.
  - Deploy: "reads the local schema with the runner in check mode before any Cloudflare call", "when the local server is not answering, starts the runner in the background for the transfer and stops it", and "the transfer uses the key the runner reports". The other deploy tests switch to `fakeLocal`.

  Delete `writeDevConfig`'s test (`local.test.ts:123-139`) and the local-scope cases in `schema-check.test.ts`.
- [ ] **Step 2: Run them.** `npx vitest run cli/test/deploy.test.ts` must FAIL.
- [ ] **Step 3: Implement.**
  - Delete `writeDevConfig`, `wranglerDevArgs`, `wranglerStarter`, `StartLocal`, the wrangler `ToolName`, and the transfer's `runDev({ serve: false })` call with its throwing stub.
  - The `dev` command passes `local: localStarter()`, and `deploy` passes `local: localStarter()` next to `cfTool()`.
  - Update the comments: `LocalState.d1Id` ("the runner persists D1 under this id"), `stateDir`, `tsup.config.ts` ("miniflare is fetched with npx on demand").
- [ ] **Step 4: Update the docs (C7).**
  - README:39: "The first run downloads miniflare (the local Workers runtime, about 217 MB installed, mostly workerd) into the npx cache, never into your project; `cf` is downloaded only for deploy."
  - reference.md 9: `cf` 1.x is used only for `deploy`, `upgrade` and `destroy`. The local site runs on miniflare `5.20261208.1`, fetched with `npx -y -p miniflare@5.20261208.1` on first use, about 217 MB installed, never into your project. `FEMTOCMS_CF` sets the cf command, and `FEMTOCMS_MINIFLARE=<path to an installed miniflare package>` runs the local site offline or with a copy installed elsewhere.
  - reference.md 10: add miniflare to the `min-release-age` advice.
  - reference.md 8: drop "A `wrangler` login is not reused."
  - reference.md 441: "The CLI runs `cf` and the local runner without a shell (the runner gets its settings on stdin)".
  - `grep -rn -i "wrangler" README.md docs/reference.md cli/src` must give no hits, except the dev-config comments in `site-config.ts:6` and `cloudflare.ts:45`.
- [ ] **Step 5: Run the gate plus the build.** `npm run build:worker && npm run typecheck && npm test && npm run build` must PASS.
- [ ] **Step 6: Run a manual end-to-end check through npx.** It needs network and is not part of CI. In a new scratch folder, run `node <repo>/dist/cli/index.js dev --port 8799` with `FEMTOCMS_MINIFLARE` unset. Expect the summary, then `curl -s 127.0.0.1:8799/` returning femtocms JSON, and `.femtocms/` holding only `.gitignore`, `local.json` and `state/`. Ctrl-C must return within a few seconds, and `lsof -i :8799` must be empty afterwards. Note the result in the commit body.
- [ ] **Step 7: Commit** with `feat!: femtocms dev runs the Worker on miniflare directly; wrangler is no longer used (C)`.

---

### Task 14: Release notes and the docs sweep

**Files:**
- Create: `CHANGELOG.md`. The repo has no release notes file and the GitHub tags carry none, so this is their new home. It is not added to package `files`.
- Modify: `docs/reference.md` (Caching line 359; anything the sweep finds)

**Interfaces:** none (docs only).

- [ ] **Step 1: Write `CHANGELOG.md`** with a `## 0.6.0 (unreleased)` section. Its subsections and their entries:
  - **Upgrading from 0.5.0** (first): the database schema is now version 3 and a 0.5.0 database reads as "mismatch". Steps: export with 0.5.0 (`npx femtocms@0.5.0 --profile <name> export --out <folder>`, and `--local export` with 0.5.0's `dev` running), rebuild (production: `destroy`, then `deploy`; local: `femtocms dev --reset`), then import (`femtocms --local import <folder>` before `deploy`, or into an empty production). Link `docs/reference.md#schema-version`.
  - **Removed:**
    - `after`/`before` on entry lists. HTTP ignores them, MCP `list_entries` no longer has them, and the CLI rejects `--after`/`--before`.
    - Import no longer downloads media by URL. Files come from `media/` or must already be uploaded, `url` is ignored, and the error names the media id and file name.
    - 0.3.x exports are refused (`users`/`keys` required). Entries without authorship import with `createdBy`/`updatedBy` null.
    - `femtocms check` no longer warns about 0.3/0.4 names. A `<template data-pager|data-empty|data-error|data-prevnext>` is now the item template, in `check` and in embed.js.
    - The repair hints for a profile without a D1 id or account id.
    - `FEMTOCMS_WRANGLER`.
  - **Changed:**
    - `usage` is a reserved collection name.
    - The schema-mismatch message is short (quote it).
    - `femtocms dev` runs on miniflare `5.20261208.1` (about 217 MB, first run via npx), with no wrangler and no cf. `FEMTOCMS_MINIFLARE` is the override. `.femtocms/wrangler.json` is no longer written and a stale one is deleted. Local server log lines go to stderr. Progress lines now read "Starting the local server (Ctrl-C to stop)", and the "Applying local database migrations" line is gone. The summary prints once the server is ready. The error is now "The local server exited with code <n>" (was "wrangler dev exited with code <n>").
    - `deploy` reads the local database with the runner, and cf only for production.
    - `GET /api/<list>?preview=…` gets the public cache headers (Task 2 ruling).
  - **Wording (A6):**
    - `preview --ttl` and an unknown `--field` type now show the server's validation error instead of a CLI message (quote the old CLI texts: `--ttl must be an integer number of seconds from 1 to 2592000 (got: "…")` and `--field "…" has an unknown type "…". Available types: …`).
    - `entries get <single>` makes one request.
    - MCP instructions: unchanged text (Task 9 kept them byte-identical).
  - **Embed default markup:** the three differences from Task 10.
- [ ] **Step 2: Run the docs sweep.** `grep -n -E "after|before|wrangler|FEMTOCMS_WRANGLER|0\.3\.x|migratable|rebuild procedure|schema version \`2\`" README.md docs/reference.md`: every hit must be legitimate English or the new text. Change Caching (359) to "Requests with a key, and entry reads with `?preview=`, are `private, no-store`."
- [ ] **Step 3: Run the gate.** `npm run build:worker && npm run typecheck && npm test && npm run build && npm pack --dry-run`: everything passes and the pack lists `dist/cli/local-runner.js`.
- [ ] **Step 4: Commit** with `docs: 0.6.0 release notes and docs sweep`.
