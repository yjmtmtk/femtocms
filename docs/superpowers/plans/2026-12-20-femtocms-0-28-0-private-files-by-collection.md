# Private files by collection (0.28.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the private files already built on branch `prv0280` (entry-derived reach) into the approved simpler model: a private file belongs to exactly one non-public collection, opens for keys that read that collection (plus signed links and previews), may be held only by entries of that collection, never changes collection (a server-side copy inside R2 makes a new item in another collection, or public), and follows its collection through the trash. Public files stay exactly as in 0.27.1.

**Architecture:** One column, `media.collection` (NULL = public), replaces `media.private`. `worker/src/core/media-access.ts` shrinks to one synchronous SQL condition (`mediaOpenSql`) that never reads the database, plus `mediaOfCollectionSql` for entry writes. Every entry scan, the write mode, the defaults grant and the private-media warnings go. Uploads resolve the owning collection once (`private=<collection>`, or `for=<collection>.<field>`), and the row is inserted under a guard that the collection is still live and not public. `POST /api/media/<id>/copy` copies the current version's bytes R2 to R2 (in parts for a large file) into a new item. Collections refuse `public: true` while they own files, end their files' links when trashed, and delete them when purged.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, D1 (SQLite), R2, Web Crypto HMAC, zod, MCP SDK, commander CLI, vitest with `@cloudflare/vitest-pool-workers`.

**Spec:** `docs/superpowers/specs/2026-12-19-femtocms-private-files-design.md` (binding; revised 2026-12-20; read it first, including Decisions and "What is removed"). The superseded plan `docs/superpowers/plans/2026-12-19-femtocms-0-28-0-private-files.md` describes what is on the branch now.

**Starting point:** branch `prv0280` at `cf99977` (worktree `.worktrees/prv0280`). Version stays `0.28.0` (already set in `package.json`); nothing is published.

## Global Constraints

- **Storage:** `media.collection TEXT` (NULL = public) and `media_uploads.collection TEXT` replace `media.private` / `media_uploads.private`; `media.form_upload` and `media.link_seq` stay; partial index `media_collection ON media(collection) WHERE collection IS NOT NULL`. Schema 13, `worker/migrations/0011_v13.sql` rewritten in place. Local databases made from the earlier draft must be re-created (tests start from migrations, so they need nothing).
- **Shape:** one property `private` everywhere: `false` for a public file, the collection name for a private one (`MediaRecord.private: false | string`, the API object, MCP, export). Inputs: upload query `private=<collection>`; session body `"private": "<collection>"`; `POST /api/media/<id>/copy` `{ "private": false | "<collection>" }` (required); `PATCH /api/media/<id>` `{ "private": false }` only; MCP `upload_media private: "<collection>"`, `copy_media private: false | "<collection>"`, `update_media private: false`; CLI `--private <collection>` (upload, copy), `--public` (copy, update). `true` is refused everywhere.
- **Open rule** (`mediaOpenSql`, alias `m`): no key or submitter → `(m.collection IS NULL)`; any other key without a scope → `(m.collection IS NULL OR m.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL))`; with a scope → the same plus `AND name IN (SELECT value FROM json_each(?))` bound to the scope JSON. Preview grant: `OR (m.collection = ? AND m.id IN (SELECT value FROM json_each(?)))`. No other way to open a private file with a key. `created_by` opens nothing.
- **Write rule** (`mediaOfCollectionSql(c)`): entry writes into collection `c` look media up with `(m.collection IS NULL OR m.collection = ?)`. A miss is the issue `media not found (missing, in the trash, or private to another collection)`, expected `a public media id, or one private to this collection`, for every caller.
- **Uploads:** `private=<c>` needs `c` live, in the caller's scope (`assertInScope` → `403`) and not public. `for=<c>.<f>` makes the file private to `c` when `c` is not public, public when it is; `private` with `for` must name `c` or be left out. A submitter uploads only with `for` into a non-public collection; always private to it. Refusals store nothing. The row insert is guarded by `EXISTS (SELECT 1 FROM collections WHERE name = ? AND deleted_at IS NULL AND public = 0)`.
- **Make public / copy:** a file never changes collection. `PATCH { private: false }` needs the media rights of Task 9 (until then `canChangeAnyMedia`) and logs `media.update` labelled by the id (`{ "public": true }`); any other `private` on PATCH is refused with a hint naming copy. Copy needs staff (not a submitter), a source the caller may open (else the missing-id answer) and the upload rule for the target (private: live, non-public, in scope, guarded insert; public: staff); new id, version 1, current version's bytes, `filename`/`mimeType`/`alt` carried, `createdBy` the caller, `form_upload` 0, no dedupe; R2 to R2 without JS touching bytes, in parts above `UPLOAD_PART_SIZE`; one counted write; logs `media.copy`.
- **Media rights by collection (owner, 2026-12-20):** for a file private to `C`, what the caller may do with it (open, replace, alt, make public, trash/restore, delete, copy from it, versions) follows its role in `C`: a scoped editor/manager with `C` in scope acts as an editor/manager for it. Public media keeps `canChangeAnyMedia` (scoped editor = contributor rights). A file private to a collection outside the scope reads as missing. Task 9.
- **Collections:** `public: true` refused (`409`) while any media row (live or trashed) has `collection = name`, with a batch guard. `trashCollection` bumps `link_seq` of its files. `emptyTrash` deletes for good the media whose collection is a trashed collection (rows, versions, R2), logged `trash.empty` by id.
- **Unchanged:** signed links and `link_seq`, Cache-Control rules, `maxSize`, `form_upload` and the sweep with its cursor, `guide form --attachments` (wording only), dedupe only public↔public, activity label by id for private files, `POST /api/media/<id>/url` uncounted, `--resume` with `--private` refused.
- **Removed:** `mediaReach`, `mediaFieldSql`, `defaultMediaIds`, `lookupOpen`, the `write` and `grant` options, `privateMediaWarnings`, the uploader rule, `private=1`.
- Code, comments, docs and CHANGELOG in English. Refuse wrong input rather than ignore it. Prefer removing code over adding. No feature beyond the spec. Never print a key. No deploy, no Cloudflare access, no merge, no push, no publish in any task.
- Never use bare `git stash`. Commit messages end with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Each task ends green for the files it names; the full gate runs in Task 10: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Review Focus

1. **One condition, every path.** No query reads a private file for a caller except through `mediaOpenSql` (reads, lists, item routes, versions, trash, serving with a key, links) or `mediaOfCollectionSql` (entry writes). `grep -rn "created_by IS ?\|m.private\|\.private = \|mediaReach\|mediaFieldSql\|defaultMediaIds\|lookupOpen\|privateMediaWarnings" worker/src` prints nothing. Pinned in Task 2 (`each caller opens public files and the private files of the live collections it reads`) and Task 3.
2. **Cross-collection holds** are refused identically on every write path (create, PATCH, batch, PUT single, revision restore, a submitter's create), with the same issue text whether or not the caller may open the file, and the same as a missing id. Pinned in Task 3 (`an entry holds public files and files private to its own collection, on every write path`).
3. **Collection life cycle.** Trash closes the files and ends their links; restore opens them but not the old links; purge deletes rows and R2 objects; `public: true` is refused while files exist (including trashed ones), and an upload or copy landing between check and write is refused by its guard. Pinned in Task 4 (`a collection made public during the upload ...`) and Task 6.
4. **Uploads store nothing on refusal** (D1 rows and R2 objects counted before and after), `for` decides privacy, and a submitter can never create a public file. Pinned in Task 4.
5. **Public paths** (visitor reads, feeds, sitemap, render, expand) never carry a private file; the existing `public paths never carry a private file` test still passes after Task 2 with only its fixture changed.
6. **Copy** never passes bytes through JS (`storeExactly` / FixedLengthStream for every put and part), aborts its multipart upload and deletes its object on any failure, answers a source the caller may not open exactly like a missing id, and inserts under the same guard as an upload. Pinned in Task 5.
7. **Nobody loses access that matters:** the role/scope table in Task 2 is the contract; the uploader rule's removal is pinned by `an upload no longer opens for its uploader outside the collections it reads`.

## Rulings (from the spec's Decisions, for quick reference)

- Store the collection by **name** (names never change; a purge deletes the files with the name).
- **`for` decides** where a form-field upload belongs.
- **Submitters may put public files** into drafts again, and any file private to their collection (they learn nothing: their answer is `{ id }`).
- **No move** (owner, 2026-12-20): copy + delete covers it with no in-use rule. **Make public** needs the media rights of the file's collection (Task 9); the MCP `update_media` tool keeps its registration (`rights.anyMedia`). **Copy** follows the upload rule for its target; `copy_media` is registered where `upload_media` is.
- **A trashed collection's files** are part of its trash item: not listed, not restorable on their own while it is in the trash (they read as missing), purged with it.
- **No new list filter;** `media list` shows the collection in its `private` column.
- **Export** writes files of live collections only and drops entry values naming another collection's file; **import** refuses a `private` that is not `false` or a non-public collection of the file.

## Error texts (use exactly)

- `NO_COLLECTION(name)`: `There is no collection "<name>"` (a trashed collection counts as none).
- `PUBLIC_COLLECTION(name)`: `Collection "<name>" is public, so it cannot own private files`.
- `PRIVATE_SHAPE`: `private is false (a public file) or the name of the collection the file belongs to`.
- Upload hint for the first and third: `Send private=<collection>, the collection the file belongs to (such as private=applications). Without private the file is public.`; for the second: `Upload into a collection with public: false, or make this one private first (collections update).`
- `for` mismatch: `for names a field of <c>, so private must be <c> or left out`.
- Submitter into a public collection (`403`): `A form uploads only into a collection that is not public`, hint `Make <c> private (public: false): a form's files are private.`
- Write miss: `media not found (missing, in the trash, or private to another collection)`.
- PATCH `private` other than `false` (`422`): issue message `private can only be false here (make a private file public)`, expected `false`; hint `A file keeps its collection. To put it into another collection, or to make a public file private, copy it: POST /api/media/<id>/copy {"private": "<collection>"} (femtocms media copy <id> --private <collection>), then delete the old one for good if it must go.`
- Copy refusals: `private` missing or not `false`/string → `validation_failed` `PRIVATE_SHAPE` on `private`; a target with a problem → `validation_failed` on `private` with `NO_COLLECTION`/`PUBLIC_COLLECTION`; outside the scope → `403` (`assertInScope`); a source the caller may not open → the missing-id `404`.
- Public switch (`409`): `Collection "<c>" owns <n> private file(s), so it cannot be made public` (`1 private file`, `2 private files`), hint `Make each public (femtocms media update <id> --public), or copy it into another collection (femtocms media copy <id> --private <collection>) and delete it; files in the trash count too. femtocms media list shows each file's collection.`

---

### Task 1: Storage and shape: `media.collection` replaces `media.private`

No behaviour changes except the shape of `private` (the collection name instead of `true`). The old open rule keeps working on the new column so the suite stays green.

**Files:**
- Modify: `worker/migrations/0011_v13.sql`, `worker/src/core/types.ts` (`MediaRecord.private: false | string`), `worker/src/core/media.ts` (`MediaRow.collection: string | null` replaces `private`, `toRecord`, `UploadOptions.private?: string`, `insertMediaRows`, `SAME_BYTES` → `m.collection IS NULL`, `putMediaObject`, `serveTarget` reads `m.collection`, `updateMedia` uses `collection`), `worker/src/core/media-upload.ts` (`UploadRow.collection`, `startUpload` input `private?: string`, `finish`, `completeUpload`, `assertCanStream` → `typeof opts.private === "string"`, `refusePrivateOn(what, value: unknown)`), `worker/src/core/media-versions.ts`, `worker/src/core/media-links.ts` (`row.collection === null` is public), `worker/src/core/media-access.ts` (mechanical: `private = 0` → `collection IS NULL`, `private = 1` → `collection IS NOT NULL`), `worker/src/core/present.ts` (`m.private` is truthy for private: keep `filter((m) => m.private)`), `worker/src/core/activity.ts` (`mediaLabelSql`: `CASE WHEN ${alias}.collection IS NOT NULL THEN ...`), `worker/src/core/trash.ts` (`FORM_UPLOAD_SQL`: `${a}.form_upload = 1 AND ${a}.collection IS NOT NULL`), `worker/src/core/transfer.ts` (export `private: r.collection ?? false`; `formUpload: r.form_upload === 1 && r.collection !== null`; import reads `private` as `false | string`, refusing anything else with the `PRIVATE_SHAPE` message; INSERT column `collection`), `worker/src/core/entries.ts` (`privateMediaWarnings` reads truthiness; it is removed in Task 3), `worker/src/core/media-forms.ts` (`streamUpload(..., { private: f.collection, field: at })`), `worker/src/http/routes.ts` (`private: query(c).get("private") ?? undefined`; session body `private` must be a string, else `invalid([{ path: "private", message: PRIVATE_SHAPE, expected: "collection name", received }])`), `worker/src/mcp/server.ts` (`upload_media private: z.string().optional()`, passed through)
- Modify tests: `worker/test/fixtures/private.ts` (see Interfaces), `worker/test/migrations.test.ts`, and every test that sends or expects the old mark: `grep -rln "private: true\|private=1\|private: 1\|SELECT private\|\.private)" worker/test` (expect: media-access, media-forms, media-upload, media-private-*, media-usage, transfer, mcp, present, entries, collections tests)

**Interfaces:**
- `MediaRecord.private: false | string` (required in every literal); `MediaRow.collection: string | null`; `UploadOptions { dedupe?: boolean; private?: string; field?: string }`; `startUpload(ctx, input: { ...; private?: string; for?: string })`.
- `0011_v13.sql` exactly:

```sql
-- Schema 13 (femtocms 0.28.0): private files. A private file belongs to one collection that is not public (its name;
-- NULL is a public file, as every file that exists now stays). See media-access.ts for who may open it.
-- form_upload marks a file a form (a submitter key) uploaded, set at upload and never changed: the orphan sweep owns it.
-- link_seq counts the times the item (or its collection) went to the trash; a signed link signs it, so a restore does
-- not revive old links. An upload session carries the collection to its item.
ALTER TABLE media ADD COLUMN collection TEXT;
ALTER TABLE media ADD COLUMN form_upload INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media ADD COLUMN link_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media_uploads ADD COLUMN collection TEXT;
CREATE INDEX media_collection ON media(collection) WHERE collection IS NOT NULL;
UPDATE settings SET value = '13' WHERE key = 'schema_version';
```

- `worker/test/fixtures/private.ts`:
  - `privateSite()` also creates `staff` (`public: false`, fields `name` text, `cv` file) and uploads `cv` and `photo` with `{ private: "applications" }`, `quotePdf` with `{ private: "quotes" }`; the doc comment lists `staff`.
  - `uploadAs(userId, opts: { private?: string; hoursAgo?; bytes?; filename?; form? })`.
  - New `export async function privateCollection(name = "files"): Promise<string>`: creates `{ name, public: false, fields: [{ name: "file", type: "file" }] }` as an admin context and returns `name`. Tests that upload a private file outside `privateSite()` call it first and use its name, so Task 4's checks never break them.

- [ ] **Step 1: Write the failing tests**

```ts
// migrations.test.ts: replaces the existing 12 → 13 test
it("schema 12 → 13 adds media.collection (every existing file public), form_upload, link_seq, media_uploads.collection and the index", async () => {
  await dropEverything();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0011_v13.sql"));
  await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, alt, created_at) VALUES ('m_000000000001','a.png','image/png',1,'','t')").run();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  expect(await env.DB.prepare("SELECT collection, form_upload, link_seq FROM media").first()).toEqual({ collection: null, form_upload: 0, link_seq: 0 });
  const names = async (t: string) => (await env.DB.prepare(`SELECT name FROM pragma_table_info('${t}')`).all<{ name: string }>()).results.map((r) => r.name);
  expect(await names("media")).not.toContain("private");
  expect(await names("media_uploads")).toEqual(expect.arrayContaining(["collection"]));
  expect(await names("media_uploads")).not.toContain("private");
  expect(await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = 'media_collection'").first<{ sql: string }>())
    .toEqual({ sql: "CREATE INDEX media_collection ON media(collection) WHERE collection IS NOT NULL" });
});

// media-upload.test.ts, describe("private uploads")
it("a private upload reads back as private: <its collection>, a public one as private: false", async () => {
  const files = await privateCollection();
  const priv = await uploadMedia(admin(), { bytes: PDF, filename: "a.pdf" }, { private: files });
  const pub = await uploadMedia(admin(), { bytes: PNG, filename: "b.png" });
  expect(priv.private).toBe("files");
  expect(pub.private).toBe(false);
  expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(priv.id).first()).toEqual({ collection: "files" });
});
it("dedupe never crosses the mark", async () => {
  const files = await privateCollection();
  const priv = await uploadMedia(admin(), { bytes: PNG, filename: "a.png" }, { private: files });
  const pub = await uploadMedia(admin(), { bytes: PNG, filename: "b.png" }, { dedupe: true });
  expect(pub.id).not.toBe(priv.id);
  expect(pub.existing).toBeUndefined();
  const again = await uploadMedia(admin(), { bytes: PNG, filename: "c.png" }, { dedupe: true, private: files });
  expect([priv.id, pub.id]).not.toContain(again.id);
  expect((await uploadMedia(admin(), { bytes: PNG, filename: "d.png" }, { dedupe: true })).id).toBe(pub.id);
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts worker/test/media-upload.test.ts` — Expected: FAIL (`no such column: collection`; `privateCollection` is not exported).
- [ ] **Step 3: Implement** the files above mechanically: every `private = 0` → `collection IS NULL`, `private = 1` → `collection IS NOT NULL`, `private ? 1 : 0` → the name or `null`, `r.private === 1` → `r.collection ?? false`. Then convert the tests: `private: true` → the collection the test means (`"applications"` for `cv`/`photo`, `"quotes"` for `quotePdf`, `privateCollection()` elsewhere), `private=1` → `private=applications`, expectations of `private: true` → the name, `SELECT private` → `SELECT collection`. Do not change any expected status, count or rule.
- [ ] **Step 4: Run** `npm run build:worker && npm run typecheck && npx vitest run worker/test` — Expected: build and typecheck clean; `Test Files  NN passed`, no failures.
- [ ] **Step 5: Commit** `refactor: media.collection replaces the private mark; private is false or the collection name` (+ trailer)

---

### Task 2: Who may open a file: the collection's readers

**Files:**
- Rewrite: `worker/src/core/media-access.ts`, `worker/test/media-access.test.ts`
- Modify: `worker/src/core/lookups.ts` (`lookupStatements(db, ids, media: OpenSql)`, `loadLookups(ctx, ids, media?: OpenSql)` defaulting to `mediaOpenSql(ctx)`; delete `lookupOpen`), `worker/src/core/present.ts` (preview: `loadLookups(ctx, ids, mediaOpenSql(ctx, { preview: { collection: collection.name, ids: [...grant] } }))` when there is a grant), `worker/src/core/media.ts` (`listMedia`: `const open = mediaOpenSql(ctx)`, no `await`), `worker/src/core/trash.ts` (`trashedMedia`, `findItem`: no `await`), `worker/src/core/entries.ts`, `worker/src/core/batch.ts` (call sites of `lookupOpen` now pass `mediaOpenSql(ctx)`; the write filter comes in Task 3)
- Modify tests whose expectations followed entry-derived reach: `worker/test/media-private-staff.test.ts` (`the media list holds only what it may open`: `sae` total `3` = cv, photo, pub; replace `an upload of its own opens, and a file an entry of its scope holds opens` with the uploader test below; `unscoped staff opens every file, and a scoped editor still does not list a file no entry holds` → a scoped editor lists every file of its collection), `worker/test/media-private-serve.test.ts`, `worker/test/media-private-read.test.ts` (a key opens by collection; keep every 404 for keys outside the collection)

**Interfaces:**

```ts
export interface OpenSql { sql: string; binds: unknown[] }
/** The media rows (alias `alias`, default `m`) the caller may open. Never reads the database. */
export function mediaOpenSql(ctx: Ctx, opts?: { alias?: string; preview?: { collection: string; ids: string[] } }): OpenSql;
/** Public files and files private to `collection`: what an entry of `collection` may hold. */
export function mediaOfCollectionSql(collection: string, alias?: string): OpenSql;
export async function findOpenMedia(ctx: Ctx, id: string, opts?: { trashed?: boolean }): Promise<MediaRow | null>; // unchanged contract
export async function hiddenMedia(ctx: Ctx, ids: string[]): Promise<Set<string>>; // unchanged contract; one query, none when ids is empty
```

`mediaOpenSql` SQL exactly as in Global Constraints; the alias must match `/^[a-z_][a-z0-9_]*$/i` (else it throws). Visitor test: `ctx.role === "public" || ctx.role === "submitter"`. Scope: `scopeOf(ctx)`.

- [ ] **Step 1: Write the failing tests** (`media-access.test.ts`, replacing the file; keep its `opens` helper but call `mediaOpenSql` without `await`)

```ts
it("each caller opens public files and the private files of the live collections it reads", async () => {
  const s = await privateSite();
  const all = [s.cv, s.photo, s.pub, s.quotePdf];
  for (const who of ["owner", "hanako", "ria"]) expect(await opens(ctxOf(who), all)).toEqual(new Set(all)); // admin, contributor, reader: no scope
  expect(await opens(admin(), all)).toEqual(new Set(all));
  expect(await opens(ctxOf("sae"), all)).toEqual(new Set([s.cv, s.photo, s.pub])); // editor [applications]
  expect(await opens(ctxOf("rui"), all)).toEqual(new Set([s.pub, s.quotePdf])); // reader [quotes]
  expect(await opens(ctxOf("sam"), all)).toEqual(new Set([s.pub])); // submitter [applications]
  expect(await opens(pub(), all)).toEqual(new Set([s.pub]));
});
it("no entry is needed and none counts: drafts, unpublished and trashed entries change nothing", async () => {
  const s = await privateSite();
  expect(await opens(ctxOf("sae"), [s.photo])).toEqual(new Set([s.photo])); // no entry holds photo
  await unpublishEntry(ctxOf("owner"), "quotes", s.quote);
  await trashEntry(ctxOf("owner"), "quotes", s.quote);
  expect(await opens(ctxOf("rui"), [s.quotePdf])).toEqual(new Set([s.quotePdf]));
});
it("an upload no longer opens for its uploader outside the collections it reads", async () => {
  await privateSite();
  const id = await uploadAs("u_sae", { private: "quotes" });
  expect(await opens(ctxOf("sae"), [id])).toEqual(new Set());
  expect(await findOpenMedia(ctxOf("sae"), id)).toBeNull();
});
it("a trashed collection's files open for nobody, and open again when it is restored", async () => {
  const s = await privateSite();
  const { id } = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'quotes'").first<{ id: string }>())!;
  await trashCollection(ctxOf("owner"), "quotes");
  expect(await opens(ctxOf("owner"), [s.quotePdf])).toEqual(new Set());
  expect(await opens(ctxOf("rui"), [s.quotePdf])).toEqual(new Set());
  await restoreFromTrash(ctxOf("owner"), id);
  expect(await opens(ctxOf("rui"), [s.quotePdf])).toEqual(new Set([s.quotePdf]));
});
it("a preview opens the named ids private to the named collection, nothing else", async () => {
  const s = await privateSite();
  const preview = { collection: "applications", ids: [s.cv, s.quotePdf] };
  expect(await opens(pub(), [s.cv, s.photo, s.pub, s.quotePdf], { preview })).toEqual(new Set([s.cv, s.pub]));
});
it("builds its SQL without the database, and refuses an unsafe alias", () => {
  expect(mediaOpenSql(pub())).toEqual({ sql: "(m.collection IS NULL)", binds: [] });
  expect(mediaOpenSql(ctxOf("sam"))).toEqual({ sql: "(m.collection IS NULL)", binds: [] });
  expect(mediaOpenSql(ctxOf("sae"), { alias: "x" }).binds).toEqual([JSON.stringify(["applications"])]);
  expect(mediaOpenSql(ctxOf("sae"), { alias: "x" }).sql).toContain("x.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL AND name IN");
  expect(mediaOfCollectionSql("quotes")).toEqual({ sql: "(m.collection IS NULL OR m.collection = ?)", binds: ["quotes"] });
  expect(() => mediaOpenSql(pub(), { alias: "m; DROP" })).toThrow();
});
it("hiddenMedia names what exists and may not be opened, nothing else", async () => {
  const s = await privateSite();
  expect(await hiddenMedia(ctxOf("sae"), [s.cv, s.quotePdf, s.pub, "m_000000000000"])).toEqual(new Set([s.quotePdf]));
  expect(await hiddenMedia(ctxOf("owner"), [s.cv, s.quotePdf])).toEqual(new Set());
});

// media-private-staff.test.ts
it("the media list holds every file of its collection and public files, and pages count right", async () => {
  const s = await privateSite();
  expect((await listMedia(ctxOf("sae"), { total: true })).total).toBe(3);
  expect((await listMedia(ctxOf("sae"), { limit: 2 })).hasMore).toBe(true);
  expect((await listMedia(ctxOf("sae"), {})).items.map(idOf).sort()).toEqual([s.cv, s.photo, s.pub].sort());
  expect((await listMedia(ctxOf("owner"), { total: true })).total).toBe(4);
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-access.test.ts worker/test/media-private-staff.test.ts` — Expected: FAIL (`mediaOfCollectionSql` is not exported; the list total is 2).
- [ ] **Step 3: Implement.** Rewrite `media-access.ts` (header comment: the rule in four lines; no imports of `listCollections`, `FieldDef`, `FIELD_NAME_RE`, `isStaff`). `hiddenMedia` returns early for an empty list. Fix the callers above. Update the read, serve and staff tests listed under Files: each place that expected a scoped key to be refused a file of its own collection, or to open a file of another collection through an entry, now follows the collection.
- [ ] **Step 4: Run** `npx vitest run worker/test/media-access.test.ts worker/test/media-private-staff.test.ts worker/test/media-private-serve.test.ts worker/test/media-private-read.test.ts worker/test/preview.test.ts worker/test/present.test.ts` — Expected: PASS. Then `npx vitest run worker/test` — Expected: PASS except `media-private-write.test.ts` cases about the write rule, which Task 3 rewrites (list them in the task report; mark nothing as skipped).
- [ ] **Step 5: Commit** `feat: a private file opens for the readers of its collection` (+ trailer)

---

### Task 3: Writes: an entry holds only public files and files of its own collection

**Files:**
- Modify: `worker/src/core/entries.ts` (`checkBatch` and every lookup that feeds `refIssues`, including `restoreRevision`: `mediaOfCollectionSql(c.name)`; delete `privateMediaWarnings`, the `grant`/`mode` lines and their imports; unchecked saves and `requestReview` present with `mediaOpenSql(ctx)`), `worker/src/core/batch.ts` (same; `batchWarnings` back to its 0.27.1 signature and body), `worker/src/core/lookups.ts` (delete `defaultMediaIds`), `worker/src/core/write-plan.ts` (`refIssues` miss text and `expected`)
- Rewrite: `worker/test/media-private-write.test.ts`
- Modify: tests that asserted `media not found (missing or in trash)` (`grep -rln "missing or in trash" worker/test cli/test`)

**Interfaces:**
- `refIssues(refs, lk)` unchanged signature; the miss is `{ path, message: "media not found (missing, in the trash, or private to another collection)", expected: "a public media id, or one private to this collection", received: id }`.

- [ ] **Step 1: Write the failing tests**

```ts
const NOT_HERE = "media not found (missing, in the trash, or private to another collection)";
it("an entry holds public files and files private to its own collection, on every write path", async () => {
  const s = await privateSite();
  await createCollection(ctxOf("owner"), { name: "profile", kind: "single", public: false, fields: [{ name: "doc", type: "file" }] });
  // The owner may open quotePdf, and still gets exactly the answer of a missing id.
  const same = async (send: (id: string) => Promise<Response>) => {
    const other = await send(s.quotePdf);
    const missing = await send(MISSING);
    expect([other.status, missing.status]).toEqual([422, 422]);
    expect(await issues(other)).toContain(NOT_HERE);
    expect(await issues(other)).toBe(await issues(missing));
  };
  await same((id) => api("POST", "/api/applications", { key: K, body: { data: { name: "x", cv: id } } }));
  await same((id) => api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { cv: id } } }));
  await same((id) => api("POST", "/api/applications/batch", { key: K, body: { items: [{ id: s.app, data: { cv: id } }] } }));
  await same((id) => api("PUT", "/api/profile", { key: K, body: { data: { doc: id } } }));
  // A scoped editor who may not open quotePdf gets the same text.
  const sae = await key("sae");
  const r = await api("POST", "/api/applications", { key: sae, body: { data: { name: "x", cv: s.quotePdf } } });
  expect(await issues(r)).toBe(await issues(await api("POST", "/api/applications", { key: sae, body: { data: { name: "x", cv: MISSING } } })));
  // A revision holding a file that is now another collection's is refused the same way.
  await api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { photos: [s.photo] } } });
  await api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { photos: null } } });
  await env.DB.prepare("UPDATE media SET collection = 'quotes' WHERE id = ?").bind(s.photo).run();
  const rev = await env.DB.prepare("SELECT id FROM entry_revisions WHERE entry_id = ? AND data LIKE ?").bind(s.app, `%${s.photo}%`).first<{ id: string }>();
  const restore = await api("POST", `/api/applications/${s.app}/revisions/${rev!.id}/restore`, { key: K });
  expect(restore.status).toBe(422);
  expect(await issues(restore)).toContain(NOT_HERE);
  // Its own collection's files and public files pass, for a scoped editor too.
  expect((await api("POST", "/api/applications", { key: sae, body: { data: { name: "y", cv: s.cv, photos: [s.pub] } } })).status).toBe(201);
});
it("a public collection holds no private file, and no write answers with a private-file warning", async () => {
  const s = await privateSite();
  const r = await api("POST", "/api/news", { key: K, body: { data: { title: "t", image: s.photo } } });
  expect(r.status).toBe(422);
  expect(await issues(r)).toContain(NOT_HERE);
  const ok = await json(await api("POST", "/api/news", { key: K, body: { data: { title: "t", image: s.pub } } }));
  expect(ok.warnings).toBeUndefined();
});
it("a submitter may put its own upload, any file of its collection and public files; nothing of another collection", async () => {
  const s = await privateSite();
  const sam = await submitterKey(); // as in media-forms.test.ts: POST /api/users/sam/keys with limits ["1000/minute"]
  const own = await uploadAs("u_sam", { private: "applications", form: true, bytes: PDF, filename: "cv.pdf" });
  for (const cv of [own, s.cv]) {
    const r = await api("POST", "/api/applications", { key: sam, body: { data: { name: "a", cv } } });
    expect(r.status).toBe(201);
    expect(Object.keys(await json(r))).toEqual(["id"]);
  }
  expect((await api("POST", "/api/applications", { key: sam, body: { data: { name: "b", photos: [s.pub] } } })).status).toBe(201);
  const other = await api("POST", "/api/applications", { key: sam, body: { data: { name: "c", cv: s.quotePdf } } });
  expect(await issues(other)).toBe(await issues(await api("POST", "/api/applications", { key: sam, body: { data: { name: "c", cv: MISSING } } })));
});
it("a field default follows the same rule when an entry is written", async () => {
  const s = await privateSite();
  await createCollection(ctxOf("owner"), { name: "intake", public: false, fields: [{ name: "pic", type: "image", default: s.photo }, { name: "t", type: "text" }] });
  const r = await api("POST", "/api/intake", { key: K, body: { data: { t: "x" } } });
  expect(r.status).toBe(422);
  expect(await issues(r)).toContain(NOT_HERE);
  const own = await uploadAs("u_owner", { private: "intake" });
  await updateCollection(ctxOf("owner"), "intake", { fields: [{ name: "pic", type: "image", default: own }, { name: "t", type: "text" }] });
  expect((await api("POST", "/api/intake", { key: K, body: { data: { t: "x" } } })).status).toBe(201);
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-private-write.test.ts` — Expected: FAIL (the owner may put `quotePdf` into `applications`; the old text `missing or in trash`).
- [ ] **Step 3: Implement.** Remove before adding: delete `privateMediaWarnings`, `defaultMediaIds`, the grant and write mode; then pass `mediaOfCollectionSql(c.name)` where a write looks media up. Update the miss text in `refIssues` and the tests that pinned the old text.
- [ ] **Step 4: Run** `npx vitest run worker/test` — Expected: PASS. `grep -rn "privateMediaWarnings\|defaultMediaIds\|lookupOpen\|mediaReach\|mediaFieldSql\|write: true" worker/src` — Expected: no output.
- [ ] **Step 5: Commit** `feat: an entry holds only public files and files private to its own collection` (+ trailer)

---

### Task 4: Uploads belong to a collection

**Files:**
- Modify: `worker/src/core/media-access.ts` (add `privateTargetProblem`), `worker/src/core/media-forms.ts` (`UploadField.public`, `uploadCollection`, `submitterUpload`), `worker/src/core/media.ts` (`insertMediaRows`: guarded insert for a private item; conflict when it was not written), `worker/src/core/media-upload.ts` (`startUpload` resolves the collection with `uploadCollection` and stores it; `completeUpload` passes it), `worker/src/http/routes.ts` (`POST /api/media`: `uploadCollection(ctx, { private, field })` before the body is stored; body-`private` refusal hint `Pass private=<collection> in the query, not in the body`), `worker/src/mcp/server.ts` (`upload_media`: `uploadCollection(ctx, { private })`; description below)
- Test: `worker/test/media-forms.test.ts`, `worker/test/media-upload.test.ts`, `worker/test/mcp.test.ts`

**Interfaces:**

```ts
// media-access.ts
/** Why `name` cannot own private files (NO_COLLECTION for a missing or trashed one, PUBLIC_COLLECTION), or null. Scope is the caller's own check. */
export async function privateTargetProblem(ctx: Ctx, name: string): Promise<string | null>;
// media-forms.ts
export interface UploadField { collection: string; public: boolean; field: FieldDef }
/** The collection a new upload belongs to (null: public), from `private` and `for`; bad_request / forbidden as in "Error texts". */
export async function uploadCollection(ctx: Ctx, opts: { private?: string; field?: UploadField }): Promise<string | null>;
```

Rules of `uploadCollection`: with `field` on a public collection, `private` given → `bad_request` `PUBLIC_COLLECTION`; else `null`. With `field` on a non-public collection: `private` given and different → `bad_request` for-mismatch; else `field.collection`. Without `field`: `private` given → `assertInScope`, then `privateTargetProblem` → `bad_request` with its hint; else `null`. `submitterUpload`: `for` required (as now), then `403` for a public collection, then `uploadCollection`; query names stay `filename`, `for`, `private` (refusal hint: `A submitter key sends only filename and for (private, if sent, names the same collection).`).

`upload_media` description of `private`: `The name of the collection the file belongs to (one with public: false): only keys that can read that collection open it, and its url in answers is a link that ends after 1 hour. Leave it out for a public file. A private file can be made public later, never private again.`

- [ ] **Step 1: Write the failing tests** (`media-forms.test.ts`; `snapshot`/`unchanged` as already defined there)

```ts
it("private=<collection> stores the file in that collection; anything else is refused and stores nothing", async () => {
  await privateSite();
  const ok = await upload("/api/media?filename=a.pdf&private=applications", K, PDF);
  expect(ok.status).toBe(201);
  expect((await json(ok)).private).toBe("applications");
  const before = await snapshot();
  for (const [q, text] of [
    ["private=1", 'There is no collection "1"'], ["private=true", 'There is no collection "true"'],
    ["private=nope", 'There is no collection "nope"'], ["private=news", 'Collection "news" is public, so it cannot own private files'],
  ]) {
    const r = await upload(`/api/media?filename=a.pdf&${q}`, K, PDF);
    expect(r.status).toBe(400);
    expect((await json(r)).error.message).toBe(text);
  }
  const outside = await upload("/api/media?filename=a.pdf&private=quotes", await key("sae"), PDF);
  expect(outside.status).toBe(403);
  await unchanged(before);
});
it("for decides: private to a non-public collection, public for a public one; a different private is refused", async () => {
  await privateSite();
  expect((await json(await upload("/api/media?filename=a.pdf&for=applications.cv", K, PDF))).private).toBe("applications");
  expect((await json(await upload("/api/media?filename=a.png&for=news.image", K, PNG, "image/png"))).private).toBe(false);
  const before = await snapshot();
  const mismatch = await upload("/api/media?filename=a.pdf&for=applications.cv&private=quotes", K, PDF);
  expect(mismatch.status).toBe(400);
  expect((await json(mismatch)).error.message).toBe("for names a field of applications, so private must be applications or left out");
  const pubField = await upload("/api/media?filename=a.png&for=news.image&private=news", K, PNG, "image/png");
  expect((await json(pubField)).error.message).toBe('Collection "news" is public, so it cannot own private files');
  await unchanged(before);
});
it("an upload session carries the collection; true and a public collection are refused", async () => {
  await privateSite();
  const start = (body: unknown) => api("POST", "/api/media/uploads", { key: K, body });
  expect((await start({ filename: "a.pdf", size: 10, private: "applications" })).status).toBe(201);
  expect(await env.DB.prepare("SELECT collection FROM media_uploads").first()).toEqual({ collection: "applications" });
  const t = await start({ filename: "a.pdf", size: 10, private: true });
  expect(t.status).toBe(422);
  expect(JSON.stringify((await json(t)).error.issues)).toContain("private is false (a public file) or the name of the collection the file belongs to");
  expect((await start({ filename: "a.pdf", size: 10, private: "news" })).status).toBe(400);
});
it("a submitter uploads only into a non-public collection, always private to it", async () => {
  await privateSite();
  const sam = await submitterKey();
  const r = await upload("/api/media?filename=cv.pdf&for=applications.cv", sam, PDF);
  expect(r.status).toBe(201);
  expect((await mediaRow((await json(r)).id))!.collection).toBe("applications");
  expect((await upload("/api/media?filename=cv.pdf&for=applications.cv&private=applications", sam, PDF)).status).toBe(201);
  expect((await upload("/api/media?filename=cv.pdf&for=applications.cv&private=quotes", sam, PDF)).status).toBe(400);
  await createCollection(ctxOf("owner"), { name: "board", public: true, fields: [{ name: "att", type: "file", maxSize: 1000 }] });
  await updateUser(ctxOf("owner"), "u_sam", { collections: ["applications", "board"] });
  const before = await snapshot();
  const pubForm = await upload("/api/media?filename=a.pdf&for=board.att", sam, PDF);
  expect(pubForm.status).toBe(403);
  expect((await json(pubForm)).error.message).toBe("A form uploads only into a collection that is not public");
  await unchanged(before);
});
it("a collection made public during the upload refuses the row and deletes the object", async () => {
  await privateSite();
  const before = await snapshot();
  await env.DB.prepare("UPDATE collections SET public = 1 WHERE name = 'quotes'").run(); // the switch lands after the check
  await expect(uploadMedia(ctxOf("owner"), { bytes: PDF, filename: "q.pdf" }, { private: "quotes" })).rejects.toMatchObject({ code: "conflict" });
  await unchanged(before);
});
```

(`updateUser` is `worker/src/core/users.ts`; `createCollection` is already imported by the private fixtures.) The conflict message of the guard: `Collection "<c>" was made public or moved to the trash during the upload`, hint `Nothing was stored. Upload again into a collection that is not public.`

- [ ] **Step 2: Run** `npx vitest run worker/test/media-forms.test.ts worker/test/media-upload.test.ts` — Expected: FAIL (no collection check, `for` does not decide, no guard).
- [ ] **Step 3: Implement** per Interfaces. `insertMediaRows`: for a private item the non-dedupe INSERT becomes `INSERT ... SELECT ?, ... WHERE EXISTS (SELECT 1 FROM collections WHERE name = ? AND deleted_at IS NULL AND public = 0)`; when the read-back row is missing and `m.private` is a string, throw the conflict (the existing `deleteUnwrittenObject` path removes the object). MCP: an `upload_media` test with `private: "applications"` answering `private: "applications"`, and `private: "news"` answering the `PUBLIC_COLLECTION` error.
- [ ] **Step 4: Run** `npx vitest run worker/test/media-forms.test.ts worker/test/media-upload.test.ts worker/test/mcp.test.ts worker/test/submitter.test.ts` — Expected: PASS. Then `npx vitest run worker/test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: a private upload names its collection, and for decides where a field's file belongs` (+ trailer)

---

### Task 5: Copying a file inside R2, and making it public

A file never changes collection. `PATCH` only makes a private file public; `copy` makes a new item (private to another collection, or public) without the bytes leaving Cloudflare.

**Files:**
- Modify: `worker/src/core/media.ts` (`updateMedia`: `private` only `false`), `worker/src/core/media-upload.ts` (new `copyMedia`, beside `storeExactly`, `prepare`, `finish`), `worker/src/core/activity.ts` (`ACTIONS` gains `media.copy`), `worker/src/http/routes.ts` (`POST /api/media/:id/copy`, registered with the other `/media/:id/...` POST routes; a counted write like every POST), `worker/src/mcp/server.ts` (`update_media private: z.literal(false)`; new `copy_media`, registered where `upload_media` is)
- Test: `worker/test/media-private-staff.test.ts` (`describe("making a file public")` keeps its tests; add `describe("copying")`), `worker/test/media-upload.test.ts` (the large copy, beside the session tests that use `PART` and `filled`), `worker/test/mcp.test.ts`

**Before coding, verify the R2 limits** (Cloudflare docs: R2 Workers API `put` and multipart, Workers subrequest limits; WebFetch is fine) and write what you found in the task report: the largest single `put` from a Worker, part size limits (min, max, equal sizes), and how many R2 binding calls one request may make on the Free and Paid plans. The design below assumes a single put is fine up to `UPLOAD_PART_SIZE` and that parts are bounded; if a number you find contradicts a constant below, stop and report rather than guess.

**Interfaces:**
- `updateMedia(ctx, id, patch: { alt?: string; private?: unknown })`: `assertCanChangeMedia` first; `private` must be `undefined` or `false`, else `validation_failed` with the issue `{ path: "private", message: PATCH_PRIVATE, expected: "false", received }` and the copy hint (Error texts). `false` on a private file → `collection = NULL` (the existing statement and its log row); `false` on a public file changes nothing and logs nothing.
- `copyMedia(ctx: Ctx, id: string, input: { private?: unknown }): Promise<MediaRecord>` in this order:
  1. `assertStaff(ctx)` (a submitter or reader: `403`, before anything is read).
  2. `private` must be `false` or a string: else `validation_failed` `{ path: "private", message: PRIVATE_SHAPE, expected: 'false | "<collection>"', received }` (`true`, missing, a number). The route refuses body keys other than `private` (`validation_failed`, as `PATCH` does for unknown keys).
  3. The source: `findOpenMedia(ctx, id)`; `null` → exactly the error a missing id gives (`getMediaRecord`'s `not_found`).
  4. The target: a string → `uploadCollection(ctx, { private })` (Task 4: `assertInScope` `403`, `privateTargetProblem`), but re-thrown as `validation_failed` on `private` with the same message (a body field, as the PATCH refusals are); `false` → `null` (public).
  5. The bytes: the source's current-version object (the key serving reads, `serveTarget`), into `r2Key(newId)`. Size ≤ `UPLOAD_PART_SIZE`: one `get` and one `put` through `storeExactly` (its MD5 is kept). Larger: `createMultipartUpload`, then per part a ranged `get` (`{ offset, length }`) piped through `storeExactly` into `uploadPart`, parts of `copyPartSize(size)` bytes, `complete`; any failure aborts the multipart upload (MD5 `null`, as multipart uploads have). `copyPartSize(size) = max(UPLOAD_PART_SIZE, ceil(size / COPY_MAX_PARTS / MiB) * MiB)` with `COPY_MAX_PARTS = 400` (two binding calls per part, inside 1,000); a size whose part would pass R2's largest part → `payload_too_large` before anything is stored, hint `Upload it again instead (an upload session has no such limit).` A source object missing from R2 → the missing-id error, nothing stored.
  6. The row: `finish(ctx, p, size, source.alt, ctx.user!.id, md5, { private: collection ?? undefined, dedupe: false })` with `p = { id, key, filename: source.filename, mimeType: source.mimeType, replace: false }`: version 1, `form_upload` 0, and Task 4's guarded insert (a target made public or trashed meanwhile → its conflict, object deleted).
  7. The log: one `media.copy` row in the same batch as the insert (target the new id, label as `mediaLabelSql` gives for that row: the id when private, the filename when public; detail `{ from: "<source id>" }`). Uploads log nothing, so this is the copy's own row; pass it to `insertMediaRows` as an option rather than writing it after.
- Route: `POST /api/media/:id/copy` → `201` with `presentMedia(ctx, record)` (a private copy's `url` is a 1-hour link, as for an upload).
- MCP `copy_media { id: string, private: false | string }` (both required), registered for the same callers as `upload_media`; description `Copy a media file into a new item, inside Cloudflare (nothing is downloaded): private names the collection the copy belongs to (one with public: false), false makes a public copy. The source stays as it is; the copy gets a new id and URL and holds only the current version. Use it to put a file into a second collection, or to hide a file that was public (copy it private, put the copy into the entries, then delete the old one for good).` Answer: the media object, as `upload_media` answers.
- MCP `update_media private`: `z.literal(false).optional()`, description `false makes a private file public for good (anyone with its URL can open it). To put a file into another collection, or make a public file private, use copy_media.`

- [ ] **Step 1: Write the failing tests**

```ts
// media-private-staff.test.ts
const PATCH_PRIVATE = "private can only be false here (make a private file public)";
it("PATCH private takes only false; a collection name or true is refused with the copy hint, and nothing changes", async () => {
  const s = await privateSite();
  for (const value of ["staff", true, "applications"]) {
    const r = await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: value } });
    expect(r.status).toBe(422);
    const { error } = await json(r);
    expect(error.issues).toEqual([{ path: "private", message: PATCH_PRIVATE, expected: "false", received: value }]);
    expect(error.hint).toContain("POST /api/media/<id>/copy");
  }
  expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.photo).first()).toEqual({ collection: "applications" });
});
it("private: false makes a file public for good, logged by id; its collection is gone", async () => {
  const s = await privateSite();
  expect((await json(await api("PATCH", `/api/media/${s.cv}`, { key: K, body: { private: false } }))).private).toBe(false);
  expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.cv).first()).toEqual({ collection: null });
  expect((await SELF.fetch(`https://cms.test/media/${s.cv}/cv.pdf`)).status).toBe(200);
});

describe("copying", () => {
  const copy = (id: string, body: unknown, k = K) => api("POST", `/api/media/${id}/copy`, { key: k, body });
  const bytesOf = async (id: string) => new Uint8Array(await (await env.MEDIA.get(`media/${id}`))!.arrayBuffer());

  it("copies a private file into another collection: a new item, the same bytes, the source untouched", async () => {
    const s = await privateSite();
    const r = await copy(s.cv, { private: "staff" });
    expect(r.status).toBe(201);
    const c = await json(r);
    expect(c).toMatchObject({ private: "staff", filename: "cv.pdf", version: 1 });
    expect(c.id).not.toBe(s.cv);
    expect(await bytesOf(c.id)).toEqual(await bytesOf(s.cv));
    expect(await env.DB.prepare("SELECT collection, form_upload, created_by FROM media WHERE id = ?").bind(c.id).first())
      .toEqual({ collection: "staff", form_upload: 0, created_by: "u_owner" });
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.cv).first()).toEqual({ collection: "applications" });
    expect((await api("POST", "/api/staff", { key: K, body: { data: { name: "A", cv: c.id } } })).status).toBe(201);
    expect(await findOpenMedia(ctxOf("sae"), c.id)).toBeNull(); // sae reads applications only
    const row = (await listActivity(ctxOf("owner"), {})).items.find((i) => i.action === "media.copy");
    expect(row).toMatchObject({ targetId: c.id, label: c.id, detail: { from: s.cv } });
  });
  it("copies a public file private, and a private file public", async () => {
    const s = await privateSite();
    const hidden = await json(await copy(s.pub, { private: "applications" }));
    expect(hidden.private).toBe("applications");
    expect((await SELF.fetch(`https://cms.test/media/${hidden.id}/${hidden.filename}`)).status).toBe(404);
    const open = await json(await copy(s.photo, { private: false }));
    expect(open.private).toBe(false);
    expect((await SELF.fetch(`https://cms.test/media/${open.id}/${open.filename}`)).status).toBe(200);
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.photo).first()).toEqual({ collection: "applications" });
  });
  it("refuses, storing nothing: a source it may not open (like a missing id), a public target collection, true, a missing private, a submitter", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    const before = await snapshot(); // D1 media rows and R2 objects, as in media-forms.test.ts
    const hidden = await copy(s.quotePdf, { private: "applications" }, sae);
    const missing = await copy("m_000000000000", { private: "applications" }, sae);
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    const errOf = async (res: Response, id: string) => JSON.parse(JSON.stringify((await json(res)).error).replaceAll(id, "<id>"));
    expect(await errOf(hidden, s.quotePdf)).toEqual(await errOf(missing, "m_000000000000"));
    const issue = async (res: Response) => { expect(res.status).toBe(422); return (await json(res)).error.issues[0].message; };
    expect(await issue(await copy(s.cv, { private: "news" }))).toBe('Collection "news" is public, so it cannot own private files');
    expect(await issue(await copy(s.cv, { private: true }))).toBe("private is false (a public file) or the name of the collection the file belongs to");
    expect(await issue(await copy(s.cv, {}))).toBe("private is false (a public file) or the name of the collection the file belongs to");
    expect((await copy(s.cv, { private: "quotes" }, sae)).status).toBe(403); // outside its scope
    expect((await copy(s.pub, { private: "applications" }, await submitterKey())).status).toBe(403);
    await unchanged(before);
  });
});
```

`snapshot`/`unchanged`/`submitterKey` live in `media-forms.test.ts`: move them to `worker/test/fixtures/private.ts` and import them in both files.

```ts
// media-upload.test.ts, beside the session tests (PART = 32 MiB, filled(n, seed) as there)
it("a file larger than one part is copied in parts, every byte in place", async () => {
  await privateCollection("files");
  const size = 2 * PART + 1000;
  const src = await streamUpload(admin(), { body: new Blob([filled(size, 7)]).stream(), size, filename: "big.bin" }, undefined, { private: "files" });
  const c = await copyMedia(admin(), src.media.id, { private: false });
  expect(c.size).toBe(size);
  expect((await env.MEDIA.head(`media/${c.id}`))!.size).toBe(size);
  const at = async (k: string, offset: number) => new Uint8Array(await (await env.MEDIA.get(k, { range: { offset, length: 1 } }))!.arrayBuffer());
  for (const o of [0, PART - 1, PART, 2 * PART, size - 1]) expect(await at(`media/${c.id}`, o)).toEqual(await at(`media/${src.media.id}`, o));
  expect(await env.DB.prepare("SELECT md5 FROM media WHERE id = ?").bind(c.id).first()).toEqual({ md5: null }); // went up in parts
});
it("a copy into a collection made public meanwhile is refused and leaves no object", async () => {
  const s = await privateSite();
  await env.DB.prepare("UPDATE collections SET public = 1 WHERE name = 'staff'").run(); // the switch lands after the check
  const before = (await env.MEDIA.list({ prefix: "media/" })).objects.length;
  await expect(copyMedia(ctxOf("owner"), s.cv, { private: "staff" })).rejects.toMatchObject({ code: "conflict" });
  expect((await env.MEDIA.list({ prefix: "media/" })).objects.length).toBe(before);
});
```

The second test needs the check to pass first: since `uploadCollection` would refuse the public collection, run the switch from inside the copy instead (spy on `env.MEDIA.put`/`createMultipartUpload`, or flip `public` in a wrapped bucket's `put`), so that the check sees `public: 0` and the guarded insert sees `1`. Use the same technique Task 4's guard test settles on, if it found a better one.

```ts
// mcp.test.ts
it("copy_media copies inside R2; update_media takes only private: false", async () => {
  const s = await privateSite();
  const client = await connect(K); // mcp.test.ts's own helper
  const c = JSON.parse((await call(client, "copy_media", { id: s.photo, private: "staff" })).content[0].text);
  expect(c.private).toBe("staff");
  expect(JSON.parse((await call(client, "update_media", { id: c.id, private: false })).content[0].text).private).toBe(false);
  expect((await call(client, "update_media", { id: s.photo, private: "staff" })).isError).toBe(true);
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-private-staff.test.ts worker/test/media-upload.test.ts worker/test/mcp.test.ts` — Expected: FAIL (no copy route; `copyMedia` not exported; `private: "staff"` on PATCH gives the old message).
- [ ] **Step 3: Implement** per Interfaces. Remove before adding: the old `a public file cannot be made private` branch goes (one refusal, with the copy hint, covers every value but `false`). Keep the existing make-public statement (`SET collection = NULL ... AND collection IS NOT NULL`) and its log row.
- [ ] **Step 4: Run** `npx vitest run worker/test/media-private-staff.test.ts worker/test/media-upload.test.ts worker/test/mcp.test.ts worker/test/activity-content.test.ts` — Expected: PASS. If an MCP tools snapshot changes, update it and read the diff: only `update_media`, `upload_media` and the new `copy_media` lines may differ. Then `npx vitest run worker/test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: copy a file inside R2 into another collection or public; PATCH only makes a file public` (+ trailer)

---

### Task 6: A collection's private files follow the collection

**Files:**
- Modify: `worker/src/core/collections.ts` (`updateCollection`: count and guard when `next.public && !current.public`; `privateFilesGuard(db, name)` beside `definitionGuard`, marker `owns_private_files`, `isPrivateFilesGuard(e)`), `worker/src/core/trash.ts` (`trashCollection`: `UPDATE media SET link_seq = link_seq + 1 WHERE collection = ?` in its batch; `emptyTrash`: the ids of media whose `collection` names a trashed collection join the deleted media — objects, versions, rows, `trash.empty` log rows labelled by `MEDIA_LABEL`)
- Test: `worker/test/collections.test.ts` (the first two tests below), `worker/test/media-private-serve.test.ts` (the life cycle), `worker/test/media-forms.test.ts` (the trashed target; it has `upload`)

**Interfaces:**
- `privateFilesGuard(db, name): D1PreparedStatement` — `SELECT json_extract('{}', CASE WHEN EXISTS (SELECT 1 FROM media WHERE collection = ?) THEN '$owns_private_files' ELSE '$' END)`; put before `save` in the batch; a guard failure reads the count again and throws the public-switch `409`.

- [ ] **Step 1: Write the failing tests**

```ts
it("a collection that owns private files, live or in the trash, cannot be made public", async () => {
  const s = await privateSite();
  const res = await api("PATCH", "/api/collections/quotes", { key: K, body: { public: true } });
  expect(res.status).toBe(409);
  expect((await json(res)).error.message).toBe('Collection "quotes" owns 1 private file, so it cannot be made public');
  await trashMediaMany(ctxOf("owner"), [s.quotePdf], { force: true });
  expect((await api("PATCH", "/api/collections/quotes", { key: K, body: { public: true } })).status).toBe(409);
  await restoreFromTrash(ctxOf("owner"), s.quotePdf);
  await api("PATCH", `/api/media/${s.quotePdf}`, { key: K, body: { private: false } });
  expect((await api("PATCH", "/api/collections/quotes", { key: K, body: { public: true } })).status).toBe(200);
});
it("the guard refuses the switch when a private file lands after the count", async () => {
  await privateSite();
  await expect(env.DB.batch([privateFilesGuard(env.DB, "quotes")])).rejects.toThrow(/owns_private_files/);
  await expect(env.DB.batch([privateFilesGuard(env.DB, "staff")])).resolves.toBeDefined();
});
it("trashing a collection closes its files and ends their links; restoring opens them but not old links; emptying deletes them", async () => {
  const s = await privateSite();
  const owner = ctxOf("owner");
  const { url } = await createMediaLink(owner, s.quotePdf);
  const withKey = () => SELF.fetch(`https://cms.test/media/${s.quotePdf}/quote.pdf`, { headers: { Authorization: `Bearer ${K}` } });
  const { id } = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'quotes'").first<{ id: string }>())!;
  await trashCollection(owner, "quotes");
  expect((await SELF.fetch(url)).status).toBe(404);
  expect((await withKey()).status).toBe(404);
  expect((await listTrash(owner)).filter((i) => i.type === "media")).toEqual([]);
  await restoreFromTrash(owner, id);
  expect((await SELF.fetch(url)).status).toBe(404);
  expect((await withKey()).status).toBe(200);
  await trashCollection(owner, "quotes");
  await emptyTrash(owner);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM media WHERE id = ?").bind(s.quotePdf).first()).toEqual({ n: 0 });
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id = ?").bind(s.quotePdf).first()).toEqual({ n: 0 });
  expect(await env.MEDIA.head(`media/${s.quotePdf}`)).toBeNull();
  expect((await listActivity(owner, {})).items.filter((r) => r.action === "trash.empty").map((r) => r.label)).toContain(s.quotePdf);
});
it("an upload or a copy into a trashed collection is refused", async () => {
  const s = await privateSite();
  await trashCollection(ctxOf("owner"), "staff");
  expect((await json(await upload("/api/media?filename=a.pdf&private=staff", K, PDF))).error.message).toBe('There is no collection "staff"');
  expect((await json(await api("POST", `/api/media/${s.photo}/copy`, { key: K, body: { private: "staff" } }))).error.issues[0].message).toBe('There is no collection "staff"');
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/collections.test.ts worker/test/media-private-serve.test.ts worker/test/media-forms.test.ts` — Expected: FAIL (the switch succeeds; the link still opens after the trash; the purge leaves the row; `privateFilesGuard` is not exported).
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Run** `npx vitest run worker/test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: a collection's private files follow it through the trash, and keep it from going public` (+ trailer)

---

### Task 7: Export and import carry the collection

**Files:**
- Modify: `worker/src/core/transfer.ts` (export media query `WHERE deleted_at IS NULL AND (collection IS NULL OR collection IN (SELECT name FROM collections WHERE deleted_at IS NULL))`; `Targets.media: Map<string, string | null>`; `exportableData`/`exportableValue` take the entry's collection and drop a media value private to another one with the message `media is private to another collection`; import: `private` absent or `false` → public, a string must name a collection of the file with `public: false`, else `validation_failed` on `media[i].private` (`PRIVATE_SHAPE` for a non-string, `There is no collection "<name>" in the file`, `Collection "<name>" is public, so it cannot own private files`); `formUpload: true` needs a string `private` (`Only a private file can be a form upload: a form upload made public is ordinary media`); the entry reference check refuses a media id private to another collection with `media not found (not in the import, or private to another collection)`), `worker/src/core/types.ts` / `ExportData` comment
- Test: `worker/test/transfer.test.ts`, `worker/test/round-trips.test.ts` if it pins `private`

- [ ] **Step 1: Write the failing tests**

```ts
it("export writes private as false or the collection, leaves out a trashed collection's files, and drops another collection's file from an entry", async () => {
  const s = await privateSite();
  await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.pdf', ?) WHERE id = ?").bind(s.cv, s.quote).run(); // a stale hold
  const out = await exportData(ctxOf("owner"));
  const byId = new Map(out.media.map((m) => [m.id, m]));
  expect(byId.get(s.cv)!.private).toBe("applications");
  expect(byId.get(s.pub)!.private).toBe(false);
  expect(out.entries.find((e) => e.id === s.quote)!.data.pdf).toBeUndefined();
  expect(out.dropped).toContainEqual({ collection: "quotes", entry: s.quote, path: "data.pdf", message: "media is private to another collection" });
  await trashCollection(ctxOf("owner"), "quotes");
  expect((await exportData(ctxOf("owner"))).media.map((m) => m.id)).not.toContain(s.quotePdf);
});
it("import refuses a private that is not false or a non-public collection of the file", async () => {
  const collections = [{ name: "apps", kind: "list", public: false, fields: [] }, { name: "board", kind: "list", public: true, fields: [] }];
  const item = (p: unknown) => ({
    id: "m_000000000001", filename: "a.pdf", mimeType: "application/pdf", size: 1, width: null, height: null, alt: "",
    createdAt: "2026-11-26T00:00:00.000Z", url: "https://old.test/media/m_000000000001/a.pdf?v=1", private: p,
  });
  const messages = async (p: unknown) => {
    const e = await importData(admin(), { data: emptyDump({ collections, media: [item(p)] } as Partial<ExportData>) }).then(() => null, (x) => x);
    return e === null ? [] : (e as { issues: { path: string; message: string }[] }).issues.filter((i) => i.path === "media[0].private").map((i) => i.message);
  };
  expect(await messages(true)).toEqual(["private is false (a public file) or the name of the collection the file belongs to"]);
  expect(await messages("nope")).toEqual(['There is no collection "nope" in the file']);
  expect(await messages("board")).toEqual(['Collection "board" is public, so it cannot own private files']);
  expect(await messages("apps")).toEqual([]); // last: it may import
});
// The existing createdBy / formUpload round-trip test: its private media now carry private: "<collection>", and a
// formUpload: true with private: false is refused with "Only a private file can be a form upload: ...".
```

`emptyDump`, `admin()` and `ExportData` are already in `transfer.test.ts`; `importData` is `worker/src/core/transfer.ts`.

- [ ] **Step 2: Run** `npx vitest run worker/test/transfer.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** per Files.
- [ ] **Step 4: Run** `npx vitest run worker/test/transfer.test.ts worker/test/round-trips.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: export and import carry each private file's collection` (+ trailer)

---

### Task 8: CLI and guide

**Files:**
- Modify: `cli/src/commands/content.ts` (`MediaUploadOpts.private?: string`; `--private <collection>` on `media upload`; `--resume` with `--private` still refused, same text; `mediaUpdate(client, id, { alt?, public? })` has no `--private` (with neither: `Nothing to change. Pass --alt <text> or --public`); new `media copy <id>` (`mediaCopy(client, id, { private?, public? })` → `POST /api/media/<id>/copy` `{ private: "<c>" | false }`; exactly one of `--private <collection>` and `--public`, else `Pass --private <collection> or --public (exactly one)` before any request; prints `storedText("Copied")` of the answer); `mediaListText`: the `private` column shows the collection or `-`; `storedText`: `(version 1, private to <collection>)`), `cli/src/media-upload.ts` (query `private=<collection>`; session body `private: "<collection>"`), `cli/src/commands/admin.ts` (export downloads with the key when `typeof m.private === "string"`), `cli/src/commands/guide.ts` (`--attachments`: the server uploads with `for=applications.cv` only; drop `private=1`; the sentence about who may use the upload becomes: a submitter may put its own upload, or any file of its collection, into its draft)
- Register `media copy <id>` beside `media update` in the CLI's command table (with `mediaCopy` exported for the test).
- Test: `cli/test/commands.test.ts`, `cli/test/guide.test.ts`, `cli/test/admin*.test.ts` if export is pinned there

- [ ] **Step 1: Write the failing tests**

```ts
it("upload --private <collection> sends private=<collection> (a file, --url); without it nothing is sent", async () => {
  const r = recorder({ "POST /api/media": { id: "m_000000000001" } });
  await mediaUpload(r.client, file("a.png", "hello"), { private: "applications" });
  expect(new URLSearchParams(r.calls[0]!.search).get("private")).toBe("applications");
  await mediaUpload(r.client, undefined, { url: "https://img.test/a.png", private: "applications" });
  expect(new URLSearchParams(r.calls[1]!.search).get("private")).toBe("applications");
  await mediaUpload(r.client, file("b.png", "hello"), {});
  expect(new URLSearchParams(r.calls[2]!.search).has("private")).toBe(false);
});
it("update --public sends private: false; copy sends private: <c> or false, exactly one, before any request", async () => {
  const r = recorder({ "PATCH /api/media/m_000000000001": { id: "m_000000000001" }, "POST /api/media/m_000000000001/copy": { id: "m_000000000002", version: 1, private: "staff", url: "U", urlExpiresAt: "T" } });
  await mediaUpdate(r.client, "m_000000000001", { public: true });
  expect(r.calls[0]!.json).toEqual({ private: false });
  await expect(mediaUpdate(r.client, "m_000000000001", {})).rejects.toThrow("Nothing to change. Pass --alt <text> or --public");
  await mediaCopy(r.client, "m_000000000001", { private: "staff" });
  expect(r.calls[1]!.json).toEqual({ private: "staff" });
  await mediaCopy(r.client, "m_000000000001", { public: true });
  expect(r.calls[2]!.json).toEqual({ private: false });
  for (const bad of [{}, { public: true, private: "staff" }]) {
    await expect(mediaCopy(r.client, "m_000000000001", bad)).rejects.toThrow("Pass --private <collection> or --public (exactly one)");
  }
  expect(r.calls).toHaveLength(3);
});
it("the media list shows each file's collection in its private column", () => {
  const text = mediaListText({ items: [
    { id: "m_1", filename: "a.pdf", mimeType: "application/pdf", size: 4, createdBy: null, alt: "", private: "applications" },
    { id: "m_2", filename: "b.png", mimeType: "image/png", size: 4, createdBy: null, alt: "", private: false },
  ] });
  const [, one, two] = text.split("\n");
  expect(one).toMatch(/\s+4\s+applications\s/);
  expect(two).toMatch(/\s+4\s+-\s/);
  expect(storedText("Uploaded")({ id: "m_1", version: 1, private: "applications", url: "U", urlExpiresAt: "T" }))
    .toBe("Uploaded: m_1 (version 1, private to applications)  U\nThe link works until T; femtocms media url m_1 makes a new one.");
});
// guide.test.ts, in "attachments"
expect(text).toContain("for=applications.cv");
expect(text).not.toContain("private=1");
```

- [ ] **Step 2: Run** `npx vitest run cli/test/commands.test.ts cli/test/guide.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** per Files; the `--private` option text: `Store the file as private to this collection (one with public: false): it opens only for keys that can read that collection, or with a link that ends (media url)`; `media copy`: description `Copy a file into a new item inside Cloudflare (nothing is downloaded): into a collection with --private, or public with --public. The source stays as it is.`; its `--private <collection>`: `The collection the copy belongs to (one with public: false)`; `--public`: `Make the copy public`.
- [ ] **Step 4: Run** `npx vitest run cli/test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: the CLI names the collection of a private file` (+ trailer)

---

### Task 9: Media rights follow the owning collection

Owner decision (2026-12-20): a private file follows the caller's role in its owning collection. Today every change to existing media needs `canChangeAnyMedia` (editor, manager or admin without a scope), so a scoped editor has only a contributor's rights on media. For a file private to `C` that reason (a shared file shows in collections outside the scope) does not hold. Public media keeps today's gate.

**Files:**
- Modify: `worker/src/core/access.ts` (one item-level test beside `canChangeAnyMedia`, see Interfaces; `assertCanChangeMedia(ctx, collection)` takes the item's collection), every gate on an existing item: `worker/src/core/media.ts` (`updateMedia`: alt, make public), `worker/src/core/media-upload.ts` (`replaceTarget`, session `purpose === "replace"` at completion), `worker/src/http/routes.ts` (the replace route's early check before the body: read the item with `findOpenMedia` first, then check), `worker/src/core/media-versions.ts` (list and restore a version; the comment "writeVersion reads the media row unfiltered: assertCanChangeMedia means unscoped staff" no longer holds: read through `findOpenMedia` first), `worker/src/core/trash.ts` (moving media to the trash with or without `force`, restoring media: the "contributor" branch is decided per item; a batch mixing items applies the test to each), any manager-only media check (search `isManager\|role === "manager"` near media code) the same way, `worker/src/mcp/server.ts` (tools gated by `rights.anyMedia` — `update_media`, `replace_media`, version tools, force trash — are also registered for a scoped editor or manager, with descriptions that say: for files private to your collections; public media needs an editor without a scope)
- Keep site-wide actions as they are: `media prune` (`media-usage.ts`), emptying the trash, the media list.
- Test: new `worker/test/media-private-rights.test.ts`; `worker/test/mcp.test.ts` (tool lists for a scoped editor; update a snapshot only after reading its diff)

**Interfaces:**

```ts
// access.ts
/** Whether the caller has an editor's rights on a media item: unscoped staff who publish on any item; a scoped one on a file private to a collection of its scope. */
export const canChangeMediaOf = (ctx: Ctx, collection: string | null): boolean =>
  canPublish(ctx.role) && (scopeOf(ctx) === null || (collection !== null && scopeOf(ctx)!.includes(collection)));
export function assertCanChangeMedia(ctx: Ctx, collection: string | null): void; // the existing refusal texts for public media
```

Every caller reads the item first (`findOpenMedia`, so a file the caller may not open is the missing-id answer, before any rights refusal), then passes `row.collection`. `canChangeAnyMedia` stays only for site-wide actions.

- [ ] **Step 1: Write the failing tests** (`media-private-rights.test.ts`; `privateSite()`: `sae` is an editor scoped to `applications`; `photo` is private to `applications` and uploaded by the owner; `quotePdf` is private to `quotes`; `pub` is public)

```ts
it("a scoped editor acts as an editor on files private to its collections, uploaded by anyone", async () => {
  const s = await privateSite();
  const sae = await key("sae");
  expect((await api("PATCH", `/api/media/${s.photo}`, { key: sae, body: { alt: "x" } })).status).toBe(200);
  expect((await api("POST", `/api/media/${s.photo}/replace?filename=p.png`, { key: sae, raw: PNG, type: "image/png" })).status).toBe(200);
  expect((await api("GET", `/api/media/${s.photo}/versions`, { key: sae })).status).toBe(200);
  expect((await api("POST", `/api/media/${s.photo}/versions/1/restore`, { key: sae })).status).toBe(200);
  expect((await api("POST", "/api/trash", { key: sae, body: { media: [s.cv], force: true } })).status).toBe(200); // cv is held by an entry
  expect((await api("POST", `/api/trash/${s.cv}/restore`, { key: sae })).status).toBe(200);
  expect((await json(await api("PATCH", `/api/media/${s.photo}`, { key: sae, body: { private: false } }))).private).toBe(false);
});
it("a file private to a collection outside the scope answers like a missing id, for every action", async () => {
  const s = await privateSite();
  const sae = await key("sae");
  for (const [method, path, body] of [
    ["PATCH", "/api/media/<id>", { alt: "x" }], ["GET", "/api/media/<id>/versions", undefined],
    ["POST", "/api/media/<id>/copy", { private: "applications" }],
  ] as const) {
    const hidden = await api(method, path.replace("<id>", s.quotePdf), { key: sae, body });
    const missing = await api(method, path.replace("<id>", "m_000000000000"), { key: sae, body });
    expect([hidden.status, missing.status]).toEqual([404, 404]);
  }
});
it("a scoped editor keeps a contributor's rights on public media", async () => {
  const s = await privateSite();
  const sae = await key("sae");
  expect((await api("PATCH", `/api/media/${s.pub}`, { key: sae, body: { alt: "x" } })).status).toBe(403);
  expect((await api("POST", `/api/media/${s.pub}/replace?filename=p.png`, { key: sae, raw: PNG, type: "image/png" })).status).toBe(403);
});
```

Adapt the request shapes (trash and restore routes, the replace body helper) to the ones the existing tests use (`grep -n "api(\"POST\", \"/api/trash" worker/test/*.ts`); keep every assertion. Add one MCP test: a scoped editor's tool list includes `update_media` and `replace_media`, and `update_media` on `quotePdf` answers like a missing id.

- [ ] **Step 2: Run** `npx vitest run worker/test/media-private-rights.test.ts` — Expected: FAIL (403 for the scoped editor on `photo`).
- [ ] **Step 3: Implement** per Files and Interfaces. One test, every gate: no call site keeps its own scope logic.
- [ ] **Step 4: Run** `npx vitest run worker/test` — Expected: PASS. `grep -rn "canChangeAnyMedia" worker/src` — Expected: only site-wide actions (prune, MCP instructions for public media) and `access.ts`.
- [ ] **Step 5: Commit** `feat: a scoped editor has an editor's rights on files private to its collections` (+ trailer)

---

### Task 10: Docs, CHANGELOG, upgrade notes, final gate

**Files:**
- Modify: `docs/reference.md`, `README.md` (only if a line says `private=1`, "uploader" or "entry that uses it"; the use-case row stays), `CHANGELOG.md` (`## 0.28.0` rewritten), `cli/assets/upgrade-notes.json` (the 0.28.0 note replaced)

**Reference** (search `private`, `Private`, `uploader`, `maxSize`, `media update`, `update_media`, `upload_media`):
- The media object lines (`image` field row, "Media and files"): `private` is `false` or the collection name.
- Uploading: `private=<collection>` (session `"private": "<collection>"`); `for` decides (private to a non-public collection, public for a public one; `private` with `for` must match).
- "Private files" rewritten: belongs to one non-public collection and never changes it; who opens (the table from the spec in prose); an entry holds only its collection's private files; making public (`PATCH { private: false }`); copying (`POST /api/media/<id>/copy`, `media copy`, MCP `copy_media`; the bytes stay inside Cloudflare; who may; new id, current version only; uses: one file in two collections, hiding a file that was public by copy → swap in entries → delete for good, a hired applicant's CV); the collection's life cycle (public switch refused, trash closes and ends links, restore, purge deletes); links, previews, same bytes, activity log, copies. Remove the "In a public collection ... warning" item.
- Roles: a scoped editor (or manager) has an editor's (or manager's) rights on files private to the collections of its scope (the roles table row and the "scoped media = contributor rights" note near the roles table say so; public media unchanged). Collections: `public: true` refused while it owns private files. Trash: a collection's private files are part of its item and are deleted with it. Form uploads paragraph: "while it is private".
- Submitter attachments: `for` into a non-public collection; `private`, if sent, names the same collection; a submitter's draft may hold public files and files of its collection (remove "only its own unused private uploads").
- CLI table (`media upload ... [--private <collection>]`, `media update <id> [--alt <text>] [--public]`, `media copy <id> --private <collection> | --public`, `media list` column), HTTP list (`PATCH /api/media/:id` `{ alt?, private: false }`, `POST /api/media/:id/copy` `{ private }`), MCP table (`copy_media`), Export and import (`private`, what import refuses, remove "the uploader opens its own private files"), Security notes (who opens).

**CHANGELOG `## 0.28.0`** — keep the intro paragraph; rewrite the sections:
- Added: Private files (belong to one non-public collection; `private=<collection>`, session, CLI, MCP; opens for keys that read the collection; `404` otherwise; the media object's `private` is `false` or the collection); An entry holds only its collection's private files; A scoped editor or manager has an editor's or manager's rights on its collections' private files (public media unchanged); Making public; Copying inside R2 (`media.copy` in the activity log); Collections and the trash (public switch refused, trash closes and ends links, purge deletes); Links that end (unchanged text); Files from forms (`for` decides; submitter only into a non-public collection); `maxSize`; The sweep; Tools; Export and import carry the collection, the uploader and the form-upload mark.
- Changed (against 0.27.1 only): media objects gain `private` and `stableUrl` is `null` for a private file; public uploads never dedupe against private items; a replace refuses `private` and `for`; `PATCH /api/media/<id>` refuses unknown properties; `media update` takes `--alt` or `--public` (at least one). Remove the submitter item.
- Decisions: keep those still true (link pins its version; sweep; cursor; prune and form uploads; usage; sessions carry the collection; no `GET /api/media/<id>`; `for` names a top-level field; `expires`; `--resume` with `--private`; `media.update` logged for make-public; no webhook on make-public; `maxSize` tightening; export only live collections' files; import checks; guide; MCP instructions unchanged). Replace "The read check", "Warnings", "Field defaults", "A submitter's upload" with: "One rule: a private file opens for keys that read its live collection, as one SQL condition with no entry scan"; "`for` decides where a field's file belongs"; "Making public needs an editor, manager or admin without a scope"; "No move: a file keeps its collection; copy (inside R2) + delete covers it with no in-use rule, and a private file's URL is a link that ends anyway"; "Copy streams R2 to R2 in parts, so a large file never crosses a client"; "Built first with readers derived from the entries that hold a file; replaced before release because every open needed an entry scan".
- Action needed: `PATCH /api/media/<id>` now refuses properties other than `alt` and `private`; remove others from scripts. (Nothing else changes for an existing site.)
- Migration line: `schema 13 adds media.collection, media.form_upload, media.link_seq and media_uploads.collection (and an index); existing media stay public. Run femtocms upgrade.`

**upgrade-notes.json:** replace the 0.28.0 entry's text with: ``"`PATCH /api/media/<id>` now refuses properties other than `alt` and `private` (it ignored them). Remove any others from your scripts."`` (`render: false`, `php: false`).

- [ ] **Step 1: Write the failing test** — in `cli/test/upgrade-notes.test.ts` (or wherever the notes are pinned; `grep -rln "upgrade-notes" cli/test`), assert the 0.28.0 note's text equals the line above and that no note mentions `submitter's draft`.
- [ ] **Step 2: Run** that test — Expected: FAIL (old text).
- [ ] **Step 3: Write the docs** per the lists above. Then `grep -n "private=1\|\"private\": true\|private: true\|uploader opens\|holds private media\|entry that uses it\|reads an entry" docs/reference.md README.md CHANGELOG.md cli/src worker/src` — Expected: no output (examples of the refused `true` in error texts excepted; name each remaining hit in the task report).
- [ ] **Step 4: Full gate:** `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: every step exits 0; vitest prints `Test Files  NN passed` for worker and CLI with no failures. Then the dead-code grep from Review Focus 1 — Expected: no output. `git diff main...HEAD --stat` — Expected: no change to `package.json` version (`0.28.0`).
- [ ] **Step 5: Commit** `docs: private files by collection in the reference, changelog and upgrade notes` (+ trailer)
