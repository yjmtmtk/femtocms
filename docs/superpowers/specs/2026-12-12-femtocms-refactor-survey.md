# femtocms refactor survey (0.5.0)

Date: 2026-12-12. Branch `main` at `8f87fe6` (release 0.5.0). This survey is read-only. The only command I ran that changes files was `npm run build`, which rewrote `dist/`; `dist/` is not tracked. Estimates are rough and use net lines. Line numbers refer to 0.5.0.

The owner's rules decide what counts as an improvement:
- Smaller is better; removing beats adding.
- femtocms stays general-purpose.
- No backward compatibility is owed before 1.0.
- The AI is the UI, so the clarity of tool names, output and errors matters more than internal elegance.

## Summary

| Area | Source lines | Test lines |
|---|---|---|
| `worker/src/core` | 3923 | |
| `worker/src/http` | 451 | |
| `worker/src/mcp` | 601 | |
| `worker/src/oauth` | 411 | |
| `worker/src/public` (embed 644, preview page 43) | 687 | |
| **worker total** | **5526** | `worker/test` 7181 + `worker/test-dom` 890 |
| `cli/src/commands` | 2773 | |
| `cli/src/deploy` | 827 | |
| `cli/src` top level | ~318 | |
| **cli total** | **3918** | `cli/test` 4906 |
| `migrations/` | 68 | |
| `scripts/` (build-worker 60, minify-embed 13, smoke 181) | 254 | |
| Docs (README 103, docs/reference.md 441) | 544 | |

- Total: about 9,770 source lines and about 12,980 test lines. Tests: 1017, all green, as reported by the caller.
- `tsc --noUnusedLocals --noUnusedParameters` finds nothing unused in src. Two unused imports are in tests: `cli/test/commands.test.ts:8` (`trashRestore`) and `worker/test/transfer.test.ts:2` (`beforeEach`).

Built sizes (`npm run build`):

| Output | Size |
|---|---|
| `dist/worker/index.js` | 1,859,283 B (1816 KiB) unminified; 350,527 B gzip |
| `dist/cli/index.js` | 125.6 KB |
| `embed.client.js` | 26,092 B raw; 13,531 B minified; 4,800 B min+gzip; 4,245 B min+brotli |

The Worker bundle by package, from the source map:

| Package | Size |
|---|---|
| zod | ~985 KB |
| femtocms own code | ~263 KB |
| ajv | ~204 KB |
| marked | ~141 KB |
| hono | ~76 KB |
| fast-uri | ~54 KB |
| @cfworker/json-schema | ~53 KB |
| zod-to-json-schema | ~52 KB |

The Worker is not minified, because `worker/wrangler.jsonc` has no `minify`. ajv and fast-uri are dead weight. `@modelcontextprotocol/sdk/dist/esm/server/index.js:3` imports `AjvJsonSchemaValidator` statically, but `mcp/server.ts:175` passes `CfWorkerJsonSchemaValidator`, so ajv is never used. See S-1 and S-2.

## Recommended first batch

These are ordered by lines removed against risk. Each step can be done on its own and checked with `npm test`.

1. **Remove the 0.3/0.4 compatibility leftovers.** This covers the check.ts removed attributes and templates, the embed `REMOVED_TEMPLATES`, the 0.3 import branches in transfer.ts, the siteOf repair checks, and their tests (F-6.1 to F-6.4). About −40 src and −100 test lines. Low risk.
2. **Delete `scripts/smoke.mjs`.** Nothing references it, and it dates from 0.1 (F-6.10). −181 lines. Low risk.
3. **Do a dead-code sweep.** Remove `setSetting` and the `requireRole` LEVEL map, and drop the aliases `canSeeDrafts` and `assertCanUploadMedia`. Also remove `Prompter.confirm`, `d1Name`, `allowDraft`, `createEntry`'s `internal`, the unused `assertRefs` parameter, the `getEntryRecord` wrapper, `buildSite`, the status re-check in `buildListQuery`, and the preview check in the cache (F-6.5 to F-6.9). About −60 lines. Low risk.
4. **Fold migration 0002 into 0001.** Drop the "migratable" state and the dead column `oauth_codes.user_id`, and replace the rebuild-procedure generator with a short message (F-4.1 to F-4.3). About −100 src, −30 docs and −80 test lines. Low to medium risk, because an existing 0.5.0 database then reads as "mismatch". The owner's own test sites were deleted, so this is acceptable before 1.0.
5. **Put duplicated helpers in one place.** This covers `isObject` (10 copies), the ID regexes (9), `invalid()`, `r2Key`, and the not-found errors (F-6.11). About −40 lines. Low risk.
6. **Move shared front-door logic into core, without an operation table.** This covers:
   - an entry-out step after writes
   - list-or-single reads
   - TTL and upload-source checks
   - an optional-JSON-body helper
   - passing `list_entries` arguments directly
   - one function for the MCP instructions
   - removing the CLI's copied constants

   See F-2.1 to F-2.6. About −100 lines. Low to medium risk.

Fix this bug in the same pass: `usage` is missing from `RESERVED_COLLECTION_NAMES` (F-6.12). It is a one-word fix.

Total estimated removable lines:
- First batch: about 520 src/docs/scripts lines and about 250 test lines.
- All findings below except feature removals: about 700 src/docs/scripts lines and about 450 test lines.
- If the owner also takes the feature-removal candidates: about 1,300 or more.

---

## All findings

Fields: **Where**, **Evidence**, **Lines** (estimated net removed or moved), **Risk**, and **Outside behaviour** (whether the CLI, HTTP API, MCP, schema or embed changes).

### 1. wrangler leftovers

wrangler is still needed. `cf` 1.x does deploy, upgrade and destroy. wrangler 4.x does `wrangler dev`, the bundling dry run (`scripts/build-worker.mjs`) and the vitest pool (`worker/vitest.config.ts:29` reads `worker/wrangler.jsonc`). `cf dev` exists in cf 1.0.0, but its help says it falls back to an installed Cloudflare dev server, so it does not replace wrangler yet. Check again when cf grows a native dev server.

**F-1.1 The stub wrangler runner in deploy-local**
- Where: `cli/src/commands/deploy-local.ts:228` (`wrangler: async () => { throw new Error("wrangler is not run here"); }`), `:134-182` (`wranglerStarter`), `cli/src/commands/deploy.ts:377-380, 388, 494-497, 550`.
- Evidence: `runDev` always needs a wrangler runner, even with `serve: false`, so the transfer path passes a runner that throws. `wranglerStarter` also repeats the spawn and env setup (`NO_COLOR`, `FORCE_COLOR`) from the tools runner.
- Change: split `runDev` into `prepareLocal()`, which writes the config and applies migrations, and a serve step. The `serve` option and the stub then go away. `wranglerStarter` can reuse the env builder in `tools.ts`.
- Lines: about −25. Risk: low; the tests cover dev and transfer. Outside behaviour: none.

**F-1.2 A stale comment in build-worker.mjs**
- Where: `scripts/build-worker.mjs:1` says "femtocms init". `init` no longer exists.
- Lines: 0. Risk: none. Outside behaviour: none.

Everything else that touches wrangler is still needed:
- `cli/src/deploy/tools.ts:29-33`, including `FEMTOCMS_WRANGLER`
- `cli/src/deploy/local.ts:98-115`, which writes `wrangler.json` for `wrangler dev`
- `worker/src/client-modules.d.ts`, for the Text-module rule
- the comments at `cloudflare.ts:45` and `site-config.ts:6`, which give valid reasons

### 2. Duplication across MCP, HTTP and CLI

Three front doors call the same core:
- `worker/src/http/routes.ts` (about 450 lines)
- `worker/src/mcp/server.ts` (601)
- `cli/src/commands/content.ts` (726), which talks to HTTP

The duplication is mostly the glue around core calls, not the logic.

**Should one operation table drive both MCP and HTTP?**
- About 25 of the 37 HTTP routes have an MCP counterpart.
- HTTP still needs its own code for:
  - multipart and raw-PUT media uploads
  - the preview token page
  - public caching and 201/204 status codes
  - single-collection GET and PUT
  - filters in the query string
  - users, keys, export, import and reset, which MCP does not expose
- A full table would save about 130 net lines, but it would rewrite most of `http.test.ts` (898 lines) and `mcp.test.ts` (710 lines), and it would change error wording. That is medium to high risk.
- **Recommendation: not now.** Do F-2.1 to F-2.6 first. They take about 100 lines at low risk and leave both files short enough that a table adds little.

**F-2.1 Every write is followed by the same present step**
- Where:
  - `routes.ts:263, 273, 306, 321, 328, 336, 350`
  - `mcp/server.ts:309, 336, 353, 375, 392, 401, 433`
- Evidence: 14 copies of `presentEntry(ctx, await getCollection(ctx, name), record, {})`.
- Change: the core write functions (or one `entryOut(ctx, name, record)` helper) return the presented entry.
- Lines: about −25. Risk: low. Outside behaviour: none.

**F-2.2 List-or-single reads, written twice**
- Where: `routes.ts:240-253`, `mcp/server.ts:282-289`, `cli/src/commands/content.ts:143-150`.
- Evidence: "if the collection is single, read the single entry, otherwise list" is written in both the HTTP and MCP layers. The CLI `entries get` makes two requests on a single collection: it fetches the collection first, then the entry.
- Change: add a `readCollectionEntries` helper in core. The CLI then needs one request.
- Lines: about −20. Risk: low. Outside behaviour: none, except one fewer CLI request.

**F-2.3 `list_entries` rebuilds a query string**
- Where: `mcp/server.ts:268-282`.
- Evidence: the tool turns zod-checked arguments back into `URLSearchParams` only to call `parseListParams`.
- Change: give `parseListParams` a typed front that takes an object, or pass the arguments into `buildListQuery`.
- Lines: about −12. Risk: low. Outside behaviour: none.

**F-2.4 Request checks repeated in each layer**
- Where:
  - Preview TTL: `routes.ts:358-364`, `mcp/server.ts:449-451`, `cli/src/commands/content.ts:400-410` (`MAX_PREVIEW_TTL_SECONDS` copy)
  - Upload "file xor url": `routes.ts:131-146`, `mcp/server.ts:473-480`, `content.ts:335-337`
  - `FIELD_TYPES` copy: `content.ts:28-30` (the worker's copy is at `collection-def.ts:7`)
  - Extension-to-MIME table: `content.ts:322-329` (the worker's is at `media.ts:15`)
- Evidence: the same rule is checked in up to three places, sometimes with different wording.
- Change: keep each check in core only. The CLI sends the value and shows the server's error.
- Lines: about −30. Risk: low; error text on the CLI changes slightly. Outside behaviour: the CLI's wording for these errors.

**F-2.5 The optional JSON body pattern**
- Where: `routes.ts:168-169, 213-214, 233-234, 318-319, 356-357`.
- Evidence: five copies of `const text = await c.req.text(); const body = text.trim() === "" ? {} : await jsonObject(c);`.
- Change: one `optionalJson(c)` helper.
- Lines: about −8. Risk: low. Outside behaviour: none.

**F-2.6 The MCP instructions repeat per role**
- Where: `mcp/server.ts:59-160`. Step 3 and the scheduling line appear for both admin and editor (`89-90` and `118-119`).
- Change: one builder with role conditions.
- Lines: about −20. Risk: low; the instruction text tests need a refresh. Outside behaviour: the MCP instructions text, with the same meaning.

**F-2.7 The front doors disagree on small results (AI-UX)**
- Where:
  - Delete: MCP returns `{deleted: true, id}` (`mcp/server.ts`), HTTP returns 204, and the CLI prints `{trashed: id}`.
  - Create on a single collection: MCP `create_entry` routes it to `putSingle` (`mcp/server.ts:331-337`), HTTP `POST` returns a conflict, and the CLI uses `PUT` (`content.ts:249-268`).
  - Preview: MCP adds `hint: previewSiteHint`, HTTP does not, and the CLI copies the hint text at `content.ts:390-398`.
- Evidence: an agent that uses two front doors sees different shapes for the same act.
- Change: pick one shape and wording per act. Suggested: deletes say "trashed", HTTP preview returns the hint, and the CLI shows what the server sends.
- Lines: about −10. Risk: low. Outside behaviour: yes, small changes on HTTP, MCP and CLI.

**F-2.8 Core error hints use mixed vocabularies**
- Where:
  - MCP tool names: `core/access.ts:34`, `core/collections.ts:22, 55`, `core/entries.ts:33, 113, 220, 435, 447`, `core/media.ts:195`, `core/revisions.ts:97`, `core/trash.ts:37, 47, 64`
  - HTTP paths: `core/entries.ts:50, 238` ("use PUT /api/<name>"), `core/preview.ts:17`
- Evidence: core errors reach all three front doors. A CLI user may be told to call an MCP tool, and an MCP client may be told to `PUT /api/...`.
- Change: phrase hints by what to do ("update the single entry instead") or let each front door map the error code to its own hint.
- Lines: about 0. Risk: low. Outside behaviour: error text only. This matters for the AI-UX.

### 3. Large files

| File | Lines | Verdict |
|---|---|---|
| `cli/src/commands/content.ts` | 726 | Shrink (F-2.2, F-2.4, F-3.5). Leave the commander wiring. |
| `worker/src/core/transfer.ts` | 634 | Leave as one file. It is cohesive (export/reset/import). Shrink with F-6.3 and the media-URL removal candidate. |
| `cli/src/commands/deploy.ts` | 605 | Split (F-3.1). |
| `worker/src/mcp/server.ts` | 601 | Shrink (F-2.x). |
| `worker/src/core/entries.ts` | 455 | Shrink (F-6.6). |
| `cli/src/commands/check.ts` | 394 | Shrink (F-6.1). Its core logic is fine. |
| `cli/src/commands/admin.ts` | 391 | Split (F-3.3). |
| `cli/src/commands/deploy-local.ts` | 371 | Merge into the regroup in F-3.1. |

**F-3.1 Regroup deploy.ts and deploy-local.ts**
- Where: `cli/src/commands/deploy.ts` (605) and `deploy-local.ts` (371). They import each other in a cycle (`deploy.ts:21` and `deploy-local.ts:12`).
- Evidence: deploy.ts mixes the prompter, provisioning, upgrade, destroy, dev and command wiring. deploy-local.ts holds the deploy/transfer path, the URL scan and the background server.
- Change: `dev.ts` gets `runDev`, `wranglerDevArgs`, `wranglerStarter` and `devSummaryLines`. `deploy.ts` gets provision, `runDeploy`, transfer, upgrade and destroy. This removes the cycle.
- Lines: about −15, with about 400 moved. Risk: medium; the cycle and the mocks in deploy.test need care. Outside behaviour: none.

**F-3.2 Two Prompter types**
- Where: `cli/src/commands/admin.ts:48-57` (a function) and `deploy.ts:26-64` (an object whose `confirm` at lines 27 and 41-46 is never called).
- Change: keep one `clackPrompter` and drop `confirm`.
- Lines: about −15. Risk: low. Outside behaviour: none.

**F-3.3 Split admin.ts**
- Where: `cli/src/commands/admin.ts`. Lines `19-69` hold CLI plumbing used by every command module: `guarded`, `isJson`, `clientFor` and `resolveConfirm`. The rest is keys, export/import and login/logout.
- Change: move the plumbing to a small `cli.ts` (or similar) and the keys commands to `users.ts`. `users.ts:33-41` (`usersRemove`) has its own TTY confirm prompt; make it use `resolveConfirm`.
- Lines: about −10, with about 150 moved. Risk: low. Outside behaviour: none.

**F-3.4 `buildSite()` is redundant**
- Where: `cli/src/commands/deploy.ts:96-100`.
- Lines: about −5. Risk: low. Outside behaviour: none.

**F-3.5 Human formatters in content.ts**
- Where: `cli/src/commands/content.ts:427-507`.
- Evidence: there are about 25 thin exported wrappers plus formatters. Their shape is fine, but they grow with every server field.
- Change: none now. Revisit after F-2.7.
- Lines: 0.

### 4. D1 schema and migrations

**F-4.1 Fold `0002_oauth.sql` into `0001_init.sql`**
- Where: `migrations/0001_init.sql` (51), `0002_oauth.sql` (17), the "migratable" state in `worker/src/core/schema.ts:6, 18`, `cli/src/deploy/schema-check.ts`, `docs/reference.md:186, 399-406`, and `worker/test/migrations.test.ts:67-98`.
- Evidence: pre-1.0, no compatibility is owed, and the 0.4/0.5 test sites were deleted.
- Change: one migration, and schemaState keeps only new, current, newer and mismatch.
- Lines: about −40 src, −10 docs and −35 test. Risk: low to medium; any existing 0.5.0 database reads as "mismatch" and must be rebuilt. Outside behaviour: schema version and upgrade messages.

**F-4.2 `oauth_codes.user_id` is never read**
- Where: `migrations/0002_oauth.sql:4`, written and returned at `worker/src/http/routes.ts:159, 179, 205`.
- Evidence: the token exchange uses `key_id` and the parent key, not `user_id`.
- Change: drop the column (with F-4.1).
- Lines: about −5. Risk: low. Outside behaviour: schema.

**F-4.3 Make the rebuild-procedure generator a short message**
- Where: `cli/src/deploy/schema-check.ts:105-186` (about 80 lines) and `docs/reference.md:383, 397-424`.
- Evidence: it prints a step-by-step 0.3-era rebuild: export, destroy, deploy, import. A mismatch before 1.0 only needs "export, then `femtocms destroy` and `deploy`, then import". The docs can say it once.
- Lines: about −60 src, −20 docs and −30 test. Risk: low. Outside behaviour: the CLI text on a schema mismatch.

**F-4.4 Use the name as the collection id (optional)**
- Where: `collections.id` (`c_...`). The name is already unique and immutable. Trash restore refers to `c_` ids.
- Lines: about −15. Risk: medium; it touches trash, export/import and references. Outside behaviour: schema, and ids in trash output.
- I would not do this in the first pass.

The other columns are all used: `trashed_with`, `review_requested_at`, `last_used_at`, `prefix`, `label`, `parent_key_id`, `client_id` and `client_name`. The `settings` table holds `schema_version` and `preview_secret`; both are needed.

### 5. Embed (`worker/src/public/embed.client.js`, 644 lines, 4.8 KB gzip)

**F-5.1 The `REMOVED_TEMPLATES` warning is a 0.3 leftover**
- Where: `embed.client.js:18-19, 207`. Tests: `worker/test-dom/embed.test.ts:284-286, 720-800`.
- Lines: about −8 src and −80 test. Risk: low. Outside behaviour: the embed stops warning about 0.3 template names.

**F-5.2 `FEMTOCMS_BASE` is a test hook, and the docs give the wrong reason for it**
- Where: `embed.client.js:41, 630`, `docs/reference.md:298`.
- Evidence: the docs say it is needed "when the script is loaded from another host". It is not, because `document.currentScript.src` already gives the origin. Only tests use it.
- Change: remove it from the docs. Keep it as an undocumented test hook, or let the tests set `currentScript`.
- Lines: about −3 docs. Risk: low. Outside behaviour: docs only.

**F-5.3 `window.femtocms.more` is public but only tests use it**
- Where: `embed.client.js`, at the public API object.
- Change: make it private, or keep it if the owner wants a scripting hook.
- Lines: about −3. Risk: low. Outside behaviour: the embed's public API.

**F-5.4 Two render systems: built-in markup and templates**
- Where: built-in markup (`renderField`, `appendItems`, `renderEntry`, about lines 360-546) and the template path (`fill`/`stamp`).
- Evidence: the built-in markup could be written as default templates and run through the template path.
- Lines: about −50 to −70. Risk: medium; markup changes subtly, and many DOM tests are affected. Outside behaviour: the embed's default HTML.
- This is also listed under feature-removal candidates.

The embed is already small. `data-document-title` stays, because the guide uses it.

### 6. Dead code, options, env vars and config fields

**F-6.1 Leftovers in check.ts for removed 0.3 templates and attributes**
- Where: `cli/src/commands/check.ts:16-19` (`REMOVED_TEMPLATES`/`REMOVED_ATTRS`), `70-71, 88` (`Embed.removed`), `94-98` (`removedAttrs`), `114-141` (the removed-name handling in `templateRefs`), and `341-346` (the warning loop). Tests: `cli/test/check.test.ts:220-260`.
- Lines: about −25 src and −40 test. Risk: low. Outside behaviour: `femtocms check` no longer warns about 0.3 names.

**F-6.2 The embed `REMOVED_TEMPLATES`** is covered in F-5.1.

**F-6.3 0.3 import compatibility in transfer.ts**
- Where: `worker/src/core/transfer.ts:17-20` (optional users and keys), and `updatedBy === undefined ? by` at `301, 336, 621`. Tests: the 0.3 import-without-users cases in `worker/test/transfer.test.ts`.
- Lines: about −10 src and −30 test. Risk: low. Outside behaviour: import rejects 0.3 export files.

**F-6.4 Repair checks for old config in siteOf**
- Where: `cli/src/commands/deploy.ts:212-216`, which checks for a missing `d1Id`/`accountId`. Tests: `cli/test/deploy.test.ts:38, 513` (0.3 database).
- Lines: about −5 src and −20 test. Risk: low. Outside behaviour: none for current configs.

**F-6.5 Dead functions and aliases in core**
- `setSetting` (`worker/src/core/context.ts:57-62`): only `worker/test/preview.test.ts:82` uses it.
- `requireRole` (`context.ts:33-42`): it is only ever called with `"admin"`, so the LEVEL map and the "reader" branch fold into `requireAdmin`.
- `canSeeDrafts` (`core/roles.ts:18-21`): an alias of `isStaff`.
- `assertCanUploadMedia` (`core/access.ts:74-77`): it is just `assertStaff`.
- Lines: about −20. Risk: low. Outside behaviour: none.

**F-6.6 Unused options and parameters in entries.ts and preview.ts**
- `assertRefs(..., _fields)`: an unused parameter (`core/entries.ts:154`, 5 callers).
- `createEntry(..., internal?: {id})`: an unused option (`entries.ts:230-231, 248`).
- `getEntryRecord` (`entries.ts:103-105`): a wrapper around `readEntry`.
- `allowDraft` (`entries.ts:78-80, 94-101`): every caller passes an admin or staff ctx already (`core/preview.ts:59, 113, 133`).
- Lines: about −20. Risk: low. Outside behaviour: none.

**F-6.7 Re-checks in the query and cache code**
- `buildListQuery` checks `status` again (`core/query.ts:330-333`) after `parseListParams` and zod have checked it.
- The `preview` check in `withPublicCache` (`http/cache.ts:33`) cannot be reached in practice.
- `clampInt` (`query.ts:318`) has a second copy as a local clamp in `core/media.ts:211`.
- Lines: about −12. Risk: low. Outside behaviour: none.

**F-6.8 Config fields that nothing reads**
- `Profile.site.d1Name` (`cli/src/config.ts:11`; written at `deploy.ts:159, 175`).
- `Provisioned.site`: no code in src reads it.
- Lines: about −6. Risk: low; old configs keep a harmless field. Outside behaviour: config file content.

**F-6.9 `Prompter.confirm`** is covered in F-3.2, and `buildSite` in F-3.4.

**F-6.10 `scripts/smoke.mjs`**
- Where: `scripts/smoke.mjs` (181 lines). No `package.json` script, test or doc refers to it, and it was last changed in the 0.1 era.
- Lines: −181. Risk: low. Outside behaviour: none.

**F-6.11 Duplicated helpers**
- `isObject`/`isRecord`, 10 copies:
  - `cli/src/commands/content.ts:15`, `cli/src/config.ts:32`, `cli/src/deploy/local.ts:42`, `cli/src/deploy/schema-check.ts:57`
  - `worker/src/core/entries.ts:21`, `core/present.ts:45`, `core/transfer.ts:41`, `core/validate.ts:38`, `http/routes.ts:33`, `public/preview-page.ts:7`
- ID regexes, 9 copies: `cli/src/commands/admin.ts:172`, `core/present.ts:54, 56`, `core/transfer.ts:36, 37`, `core/validate.ts:25, 26`, `http/routes.ts:29`. There are also near-copies at `core/key-format.ts:67` and `core/preview.ts:88`.
- `r2Key`: `core/trash.ts:17` and `core/media.ts:13`.
- `invalid()` helpers: in routes, entries, transfer, the MCP server and users.
- The "entry not found" error is built separately in `entries.ts:31`, `trash.ts:46` and `revisions.ts:96`.
- The "collection not found" error is built in `collections.ts:22` and `entries.ts:113`.
- The MediaRow-to-output mapping is in both `media.ts` and `present.ts`.
- Change: put the shared helpers in one worker module (`core/ids.ts` or `core/errors.ts`) and one CLI module.
- Lines: about −40. Risk: low. Outside behaviour: none, if the error text is kept.

**F-6.12 Bug: `usage` is not a reserved collection name**
- Where: `worker/src/core/ids.ts:6-8` and `worker/src/http/routes.ts:189` (`GET /api/usage`). The docs list is at `docs/reference.md:~44`.
- Evidence: a collection named `usage` can be created, but `GET /api/usage` then serves the usage report instead of the collection.
- Change: add `"usage"` to the list and to the docs.
- Lines: +1. Risk: low. Outside behaviour: creating a collection named `usage` is now refused.

**Env vars:** `FEMTOCMS_CF`, `FEMTOCMS_WRANGLER`, `FEMTOCMS_URL` and `FEMTOCMS_KEY` are all used and documented. None is dead.

### 7. Tests

**F-7.1 Context helpers redefined in about 7 worker test files**
- Where: the `admin`/`pub` ctx builders in the collections, entries, media-usage, media, present and preview test files, among others. `worker/test/fixtures/users.ts` already exports `ORIGIN`.
- Change: export the builders from the fixture.
- Lines: about −60 test. Risk: low.

**F-7.2 Duplicated CLI fakes**
- Where: `fakeRunner`/`ok` in `cli/test/deploy.test.ts` and `fakeCf`/`ok` in `cli/test/schema-check.test.ts`; the recorder in `commands.test.ts` and the server in `users.test.ts`.
- Change: one shared test helper per kind.
- Lines: about −40 test. Risk: low.

**F-7.3 Tests of compatibility behaviour that would be removed**
- Where: `check.test.ts:220-260`, `embed.test.ts:284, 720-800`, `deploy.test.ts:38, 513`, `migrations.test.ts:52-98`, and the 0.3 import-without-users cases in `transfer.test.ts`.
- These go with F-6.1, F-5.1, F-6.4, F-4.1 and F-6.3 (counted there).

**F-7.4 Two unused test imports**
- Where: `cli/test/commands.test.ts:8` (`trashRestore`) and `worker/test/transfer.test.ts:2` (`beforeEach`).
- Lines: −2.

### 8. Docs drift

| Where | Drift | Fix |
|---|---|---|
| `docs/reference.md:298` | `FEMTOCMS_BASE` is "needed when loaded from another host". It is not. | Remove (F-5.2). |
| `docs/reference.md:~44` | The reserved-names list omits `usage`. | Add it, with F-6.12. |
| `scripts/build-worker.mjs:1` | Says "femtocms init". | Fix the word (F-1.2). |
| `docs/reference.md:383, 397-424` | The 0.3-era rebuild procedure. | Shorten, with F-4.3. |
| `README.md` Commands table | Omits `usage`. | Add a row. |
| `README.md:39` | Reads as if wrangler is always downloaded; it is used only when not installed. | Minor wording. |
| HTTP preview response | Lacks the `hint` that MCP returns, though the docs describe one result. | F-2.7. |

The MCP tools table in `docs/reference.md` matches the code. The HTTP and CLI tables are accurate apart from the rows above.

### S. Bundle size (optional)

**S-1 Minify the Worker**
- Where: `worker/wrangler.jsonc`, which has no `minify`.
- Evidence: the bundle is 1816 KiB unminified. Minifying would likely cut the upload size by more than half. The gzip size matters less on Workers.
- Risk: medium. The inlining regex in `scripts/build-worker.mjs` expects one import per line, which minified output breaks. Minify after inlining, or adjust the regex.
- Outside behaviour: none.

**S-2 ajv and fast-uri are bundled but never used**
- Evidence: `@modelcontextprotocol/sdk/dist/esm/server/index.js:3` imports `AjvJsonSchemaValidator` statically, but femtocms passes `CfWorkerJsonSchemaValidator` (`mcp/server.ts:3, 175`). Together they are about 258 KB of source.
- Change: an esbuild/wrangler `alias` that points `ajv-provider.js` at a stub.
- Risk: medium; it depends on the SDK's internal paths, which could break on an SDK upgrade.
- Outside behaviour: none.
- Only worth doing if the Worker size becomes a concern.

zod (about 985 KB) is the biggest package, but the MCP SDK needs it. It stays.

---

## Feature-removal candidates (the owner decides)

None of these is in the first batch.

1. **after/before cursors on entry lists.**
   - They were added for the embed's prev/next links (fa93c00), and embed prev/next was removed in 0.4.0. `limit`/`offset`, sort and filters still cover paging.
   - Code: `core/query.ts:234-300, 353-367` (about 60 lines), `core/entries.ts:115-130`, MCP `server.ts:260-264, 275-276`, CLI `content.ts:102-103, 567-568`, and the docs.
   - Lines: about −90 src and about −150 test (the cursor tests in query, entries, mcp and commands).
   - Outside behaviour: HTTP, MCP and CLI lose `after`/`before`.
2. **Fetching media by URL during import.**
   - The CLI already uploads local media files with PUT. The server-side fetch duplicates that path and adds an outbound network call to the Worker.
   - Code: `core/transfer.ts:383-390, 494-504, 510-529`, and `cli/src/commands/admin.ts:237`.
   - Lines: about −40 src and about −30 test.
   - Outside behaviour: an import whose media has only a URL, and no local file, fails.
3. **One of the two preview paths.**
   - Path one is the `/preview/:token` HTML page. Path two is `?preview=` on `GET /api/:c/:id` plus the embed's support for it (`readEntryWithPreview`, `core/preview.ts:118-138`).
   - The token page alone covers "show me the draft".
   - Lines: about −40 src, a few embed lines, and about −40 test.
   - Outside behaviour: HTTP and embed.
4. **The built-in embed markup** (`data-fields` without a template), in favour of templates only (F-5.4).
   - Lines: about −60.
   - Outside behaviour: pages without templates need one.
5. **`scripts/smoke.mjs`** is listed in the first batch. Move it here if the owner still runs it by hand.
6. **Collection `c_` ids** (F-4.4).

## Things that look fine as they are

- `core/keys.ts`, `core/users.ts`, `core/key-format.ts` and `core/revisions.ts` are small and clear.
- OAuth (CIMD and PKCE, child keys) is fine apart from `oauth_codes.user_id`.
- `cli/src/deploy/cloudflare.ts`, `tools.ts`, `client.ts` and `config.ts` are fine apart from `d1Name`.
- In `check.ts`, the URL and template checking is fine. Only the 0.3 parts should go.
- `core/present.ts`, `core/validate.ts` and `core/collection-def.ts` are fine.
- The `FemtoError`/`errorBody` error shape is consistent across the front doors.
- The embed is already 4.8 KB gzip.
- zod, the MCP SDK and Hono are needed.
- `FEMTOCMS_CF` and `FEMTOCMS_WRANGLER` are needed overrides.
- `core/transfer.ts` should stay one file.
- Two migrations is not itself a problem. F-4.1 is about dropping the "migratable" state and its procedure text, not the file count.
