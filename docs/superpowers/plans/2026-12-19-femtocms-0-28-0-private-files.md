# Private files (0.28.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A media file can be marked private at upload: its URL alone opens nothing (404), it opens with a key whose user may read an entry that uses it (or uploaded it, or is unscoped staff) or with a signed link that ends, a form's submitter key can upload one private file into a field with `maxSize`, and nothing about a private file leaks through dedupe, lists, the activity log, public pages or shared caches.

**Architecture:** One column, `media.private` (schema 13), on the existing media model; sharing, replace, versions and trash stay one mechanism. A new module `worker/src/core/media-access.ts` owns the one rule of who may open a file, as a SQL condition over a media row (`mediaOpenSql`) that every path puts in its own query: the lookups that writes and presentation already make, the media list, the item reads, the trash, and serving. A second module `worker/src/core/media-links.ts` owns the signed links (HMAC with the preview secret over `media:<id>:<version>:<exp>`). Presentation turns a private file into a 1-hour link; a caller who may not open it gets the answer of a missing file, because the lookup leaves it out. Submitter uploads live in `worker/src/core/media-forms.ts`; the orphan sweep sits in `trash.ts` beside the other deletes for good.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, D1 (SQLite), R2, Web Crypto HMAC, zod, MCP SDK, commander CLI, vitest with `@cloudflare/vitest-pool-workers`.

**Spec:** `docs/superpowers/specs/2026-12-19-femtocms-private-files-design.md` (binding; read it first, including "Left to the builder").

## Global Constraints

- `media.private` (integer 0/1, default 0), schema 13 (`worker/migrations/0011_v13.sql`). Existing media stay public. The media object gains `private: true|false`.
- The mark is set at upload only and goes one way: private → public through `PATCH /api/media/<id>` `{ "private": false }` (CLI `media update <id> --public`, MCP `update_media`), only for `canChangeAnyMedia` callers, logged `media.update` with detail `{ "public": true }`. Public → private is `validation_failed` on `private`. A replace keeps the item's mark; the mark is per item, not per version.
- Who may open a private file: never visitors (no key) and never submitters. Another key when (1) its user reads, as staff or as a reader, a live entry (not trashed) whose `image` or `file` field holds the id (`roleIn(ctx, collection)` not `"public"`; Markdown mentions, revisions and trashed entries do not count), or (2) its user uploaded it (`media.created_by`), or (3) its user is unscoped staff (contributor, editor, manager, admin without a scope).
- Anyone else gets the answer of a missing file: `404` on the media URL (no `401`), absent from lists, `not_found` on item routes, `validation_failed` worded as for a missing file when written into an entry.
- Serving a private file: with a passing `Authorization: Bearer <key>` (active, not expired; counts against no limit) → `Cache-Control: private, no-store`; with a valid signature → `private, max-age=<seconds left>`; same `Range`, `HEAD`, `ETag` and inline/download behaviour as public media; never written to any shared cache. Public media skip all of this.
- Signed links: `?exp=<unix seconds>&sig=<base64url HMAC-SHA256>` on the versioned media path, signed with the site's preview secret over `media:<id>:<version>:<exp>`. Default 1 hour, at most 7 days. Trashing or deleting the file ends every link.
- In API answers to a key that may open it, a private media object's `url` is a 1-hour link, `urlExpiresAt` says when it ends, `stableUrl` is `null`.
- Longer links: CLI `media url <id> [--expires 7d]`, MCP `get_media_url { id, expires? }`, HTTP `POST /api/media/<id>/url { expires? }`; the same who-may-open rule; staff only (readers get no new media routes).
- Previews (`/preview/<token>`, `?preview=` reads, `POST /api/render` with `preview`) open the private files in the `image`/`file` fields of the previewed entry only.
- Submitter uploads: raw body only (`POST /api/media?filename=…`), `for=<collection>.<field>` naming a `file` or `image` field of a collection in its scope that has `maxSize`; without `maxSize` `403` with a hint to set it; `accept` applies; a body over `maxSize` is refused before it is stored. Always private, never deduped, answer `201 { id }` only, one counted write. In the entry it then creates, a submitter may put only private media it uploaded itself that no entry uses yet.
- `maxSize`: new field option, bytes, on `file` and `image` fields, any role; checked on every write that puts media into the field, and on uploads with `for`.
- Orphan sweep: private media uploaded by a submitter that no entry uses and that is older than 1 hour is deleted for good (rows, versions, R2 objects), at most 20 per run, on each submitter upload and on `media prune`; `usage` counts what waits.
- Dedupe: only public uploads dedupe, and only against public items. Activity log: a private item's label is its id (making it public logs the id too). A write that puts a private file into a public collection gets a `warnings` entry naming the field path.
- Export/import: the mark travels in `data.json`; import restores it. Import is admin-only and unchecked.
- Non-goals: per-file access lists, resizing, scanning, private files on public pages, a separate storage area.
- Code, comments, docs and CHANGELOG in English. Refuse wrong input rather than ignore it. No feature beyond the spec. Never print a key. No deploy or Cloudflare access in any task (real-Cloudflare acceptance is the controller's).
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Full gate before the branch is done: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Review Focus

1. **A scoped key that learns a private id writes it into an entry of its scope, then reads it** (the self-grant): the write must be `validation_failed` exactly as for a missing id, through every write path (create, PATCH, batch, PUT single, revision restore). Pinned in Task 6 (`a scoped writer cannot grant itself a file it learned`).
2. **Links and caches after the fact:** a link after the file is trashed, a link with `exp`, `sig` or `v` changed by one character, an expired link, a link for version 1 after a replace (opens version 1, never 2), and every private answer (200, 206, 304, HEAD) never `public`. Pinned in Task 3 (`a signed link opens exactly what it was signed for, until it ends`, `private answers are never cacheable by others`).
3. **Dedupe across the mark:** a public upload of bytes a private item holds must make a new item, not answer the private item's id and name; and a private upload never answers an existing item. Pinned in Task 1 (`dedupe never crosses the mark`).
4. **A submitter probing other people's files:** another user's private id, a public id, an id already used by an entry, and an id that does not exist all give the same issue text; the upload answer carries nothing but `id`. Pinned in Task 6 (`a submitter learns nothing about other files`) and Task 9 (`a submitter's upload answers only its id, and the file is private and its own`).
5. **Public paths:** a published entry of a public collection holding a private image (single, in a `multiple` list, in a `list` item, linked in Markdown) read by a visitor, through the feed, the sitemap, `POST /api/render`, and `expand` from another collection: no `sig=`, no private URL, the field `null` or left out. Pinned in Task 4 (`public paths never carry a private file`).

## Rulings on points the spec leaves open

- **A link pins its version.** It opens exactly the version it was signed for while that version is kept; a later replace does not end it, and a version dropped past the 10 kept gives `404` (no fallback to the latest, unlike public `?v=`).
- **The read check** is `mediaOpenSql`: unscoped staff `1`; visitors and submitters `m.private = 0`; scoped staff and readers `m.private = 0 OR m.created_by = <me> OR EXISTS (live entry of a readable collection, readers: published and in its window, with an `instr(e.data, m.id) > 0` prefilter, whose image/file field values hold the id)`. The field test is SQL built from each readable collection's definition (`mediaFieldSql`: top level, `multiple`, and one `list` level), with `e.collection_id` bound, so Markdown mentions never count. The collection list is the memoized `listCollections`, read only when there is a media id to check.
- **Sweep:** batch 20 (`SWEEP_BATCH`), "older than 1 hour" is `created_at <= now − 1h` (as prune), "uses" is any mention by an entry (live or trashed), a kept revision or a field default (as `media delete --permanent`). It runs after each submitter upload (best effort: a failure never fails the upload) and on `media prune --apply`. A dry run deletes nothing. Form uploads (private, uploaded by a submitter) are never listed or trashed by prune: they are the sweep's. The prune answer gains `swept` (ids deleted for good). The sweep writes no activity rows (uploads are not logged either).
- **Usage:** no separate private bytes. `media.orphans` (form uploads no entry uses, any age) is a new bucket, out of `unused`/`recent`, in `count`/`bytes`.
- **Upload sessions** carry the mark in a new column `media_uploads.private` (same migration).
- **No `GET /api/media/<id>` route** is added; the item routes that exist (versions, PATCH, replace, restore, delete, url) answer `not_found`.
- **`for`** names a top-level field (`<collection>.<field>`); it works with a raw body and with upload sessions (size declared), and is `400` with `{ url }`/`{ base64 }`.
- **`private` on upload:** query `private=1` (on/off) for every form of `POST /api/media`; `"private": true` in the JSON body of `POST /api/media/uploads`. A `private` key in an `{ url }`/`{ base64 }` body is `400` (send `private=1` in the query), never ignored.
- **A submitter's upload** takes only `filename`, `for` and `private=1`; any other query name (`alt`, `new`, `private=0`) is `400` naming it (names starting with `_` skipped). It is still always private.
- **A submitter's write** may put only its own unused private media: a public media id, which a submitter could put before, is now refused (CHANGELOG "Changed" and "Action needed").
- **`expires`** (HTTP, MCP, CLI): `<n>h`, `<n>d`, or a whole number of seconds, from 1 second to 7 days; anything else `validation_failed` on `expires`. A link for a public file is `400` (its URL never ends).
- **Warnings** on any write (draft too) that puts a private file into a public collection: `data.<path> holds private media <id>: visitors will not see it. If it belongs on the page, make it public (femtocms media update <id> --public).`
- **`media.update`** is a new activity action, logged only when the mark changes (alt changes stay unlogged, as before).
- **Export:** a private item has `private: true` and its plain versioned `url` (404 without a key); `femtocms export` downloads private items with the profile's key in `Authorization`.
- **Guide:** the attachment form is `femtocms guide form --attachments` (an `applications` collection with a `cv` field), so each variant stays within the guide's 40-line cap; plain `guide form` points at it.
- **MCP instructions (`COMMON_NOTES`) do not change;** tool descriptions carry the guidance; the instruction snapshots stay as they are.

---

### Task 1: Schema 13 and the mark on media

**Files:**
- Create: `worker/migrations/0011_v13.sql`
- Modify: `worker/src/core/schema.ts` (`SCHEMA_VERSION = 13`, its comment gains "0011_v13.sql sets 13"; 0001's note stays as it is), `worker/src/core/types.ts` (`MediaRecord.private`), `worker/src/core/media.ts` (`MediaRow.private`, `toRecord`, `UploadOptions.private`, `insertMediaRows`, `SAME_BYTES`, `putMediaObject`), `worker/src/core/media-upload.ts` (`startUpload` input, `UploadRow.private`, `finish`, `completeUpload`), `worker/src/core/media-versions.ts` (`writeVersion` reads `private` in its `before` SELECT), `worker/src/core/transfer.ts` (import record `private: false` for now)
- Test: `worker/test/migrations.test.ts`, `worker/test/media-upload.test.ts` (new `describe("private uploads")`), `cli/test/deploy.test.ts`, `cli/test/schema-check.test.ts`, `cli/test/local-runner.test.ts` (every pin of `12`/`0010_v12.sql` moves on, as commit 1ea489a did for 11 → 12)

**Interfaces:**
- Produces: `MediaRecord.private: boolean` (required: every literal must say it); `MediaRow.private: number`; `UploadOptions { dedupe?: boolean; private?: boolean }` (`uploadMedia`, `uploadMediaBase64`, `streamUpload`, `importMediaFromUrl` take it); `startUpload(ctx, input: { …; private?: boolean })`.
- `0011_v13.sql`: a comment, `ALTER TABLE media ADD COLUMN private INTEGER NOT NULL DEFAULT 0;`, `ALTER TABLE media_uploads ADD COLUMN private INTEGER NOT NULL DEFAULT 0;`, `UPDATE settings SET value = '13' WHERE key = 'schema_version';`

- [ ] **Step 1: Write the failing tests**

```ts
// migrations.test.ts
it("schema 12 → 13 adds media.private and media_uploads.private, every existing item public", async () => {
  await dropEverything();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name !== "0011_v13.sql"));
  await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, alt, created_at) VALUES ('m_000000000001','a.png','image/png',1,'','t')").run();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  expect(await schemaVersion()).toBe("13");
  expect(await env.DB.prepare("SELECT private FROM media").first()).toEqual({ private: 0 });
  expect(await columns("media_uploads")).toContain("private");
});
// and: the migration name list gains "0011_v13.sql"; SCHEMA_VERSION is 13; "12" is upgradable, "14" newer.

// media-upload.test.ts
describe("private uploads", () => {
  it("raw body, base64, URL and sessions store the mark; it reads back as private: true", async () => { /* one item per path, then SELECT private */ });
  it("dedupe never crosses the mark", async () => {
    const priv = await uploadMedia(admin(), { bytes: PNG, filename: "a.png" }, { private: true });
    const pub = await uploadMedia(admin(), { bytes: PNG, filename: "b.png" }, { dedupe: true });
    expect(pub.id).not.toBe(priv.id);
    expect(pub.existing).toBeUndefined();
    const again = await uploadMedia(admin(), { bytes: PNG, filename: "c.png" }, { dedupe: true, private: true });
    expect([priv.id, pub.id]).not.toContain(again.id);
    expect((await uploadMedia(admin(), { bytes: PNG, filename: "d.png" }, { dedupe: true })).id).toBe(pub.id); // public↔public still dedupes
  });
  it("a replace keeps the item's mark", async () => { /* replaceMedia on a private item → SELECT private = 1, version 2 */ });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts worker/test/media-upload.test.ts` — Expected: FAIL (no `0011_v13.sql`, no `private`).
- [ ] **Step 3: Implement.** `insertMediaRows` writes `private`; dedupe applies only when `!opts.private`; `SAME_BYTES` gains `AND m.private = 0`. Sessions store `private` and `completeUpload` passes it to `finish`. Then update the CLI tests that pin the schema version.
- [ ] **Step 4: Run** `npx vitest run worker/test/migrations.test.ts worker/test/media-upload.test.ts worker/test/media.test.ts cli/test/deploy.test.ts cli/test/schema-check.test.ts cli/test/local-runner.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: schema 13, a private mark on media set at upload` (+ trailer)

---

### Task 2: Who may open a file

**Files:**
- Create: `worker/src/core/media-access.ts`, `worker/test/fixtures/private.ts`, `worker/test/media-access.test.ts`

**Interfaces:**
- Consumes: `MediaRecord.private`, `MediaRow` (Task 1); `listCollections`, `roleIn`, `scopeOf`, `isStaff`.
- Produces:
  - `type MediaReach = "all" | "check" | "none"`; `mediaReach(ctx: Ctx): MediaReach` — `all`: `isStaff(ctx.role) && scopeOf(ctx) === null`; `none`: `public`, `submitter`; `check`: scoped staff, readers.
  - `mediaFieldSql(fields: FieldDef[], id: string): string | null` — OR of: `json_extract(e.data, '$.<f>') = <id>` (single), `EXISTS (SELECT 1 FROM json_each(e.data, '$.<f>') j WHERE j.value = <id>)` (`multiple`), and for a `list` field `EXISTS (SELECT 1 FROM json_each(e.data, '$.<l>') i WHERE <the same tests on i.value>)`; null when the fields hold no image or file field. Field names pass `FIELD_NAME_RE`, so they are inlined.
  - `interface OpenSql { sql: string; binds: unknown[] }`
  - `mediaOpenSql(ctx: Ctx, opts?: { write?: boolean; grant?: string[]; alias?: string }): Promise<OpenSql>` — a boolean SQL expression over the media row `alias` (default `m`), as in the Rulings. `grant` adds `OR <alias>.id IN (SELECT value FROM json_each(?))` (previews) for every reach. `write` changes only a submitter: `(<a>.private = 1 AND <a>.created_by = ? AND NOT EXISTS (SELECT 1 FROM entries e WHERE instr(e.data, <a>.id) > 0))`.
  - `findOpenMedia(ctx: Ctx, id: string, opts?: { trashed?: boolean }): Promise<MediaRow | null>` — the row (live, or with `trashed` in the trash) when it exists and passes `mediaOpenSql`.
  - `hiddenMedia(ctx: Ctx, ids: string[]): Promise<Set<string>>` — the ids that exist (live or trashed) and the caller may not open; empty without a query for reach `all`.
- Fixture `worker/test/fixtures/private.ts`: `PDF`, `PDF2` (bytes starting `%PDF-`), `PNG`, `privateSite(): Promise<{ cv: string; photo: string; pub: string; quotePdf: string; app: string; quote: string; news: string }>` — as admin creates `applications` (private: `name` text, `cv` file `accept: ["application/pdf"]` `maxSize: 100000`, `photos` image `multiple`, `docs` list `[{ name: "doc", type: "file" }]`), `quotes` (private: `title`, `pdf` file), `news` (public: `title`, `image` image, `body` markdown); seeds users `u_sae` editor `[applications]`, `u_rui` reader `[quotes]`, `u_ria` reader (no scope), `u_sam` submitter `[applications]`, `u_hanako` contributor; uploads private `cv` (PDF, by owner) into draft `app` (`applications.cv`), private `photo` (PNG, by owner, unused), public `pub`, private `quotePdf` (by owner) into the published entry `quote` (`quotes.pdf`); a published `news` entry with `image: pub`. Also exports `ctxOf(name)` (the seeded user's `userCtx`), `key(name): Promise<string>` (a key for that seeded user), and `uploadAs(userId: string, opts?: { private?: boolean; hoursAgo?: number; bytes?: Uint8Array; filename?: string }): Promise<string>` (uploads as admin with `ctx.now()` moved back, then sets `created_by`; for files a submitter or another user owns).

- [ ] **Step 1: Write the failing tests**

```ts
describe("mediaFieldSql", () => {
  it("tests image and file fields only, at the top, in multiple and in one list level", () => {
    const sql = mediaFieldSql(APPLICATION_FIELDS, "m.id")!;
    expect(sql).toContain("json_extract(e.data, '$.cv') = m.id");
    expect(sql).toContain("json_each(e.data, '$.photos') j WHERE j.value = m.id");
    expect(sql).toContain("json_each(e.data, '$.docs') i WHERE json_extract(i.value, '$.doc') = m.id");
    expect(mediaFieldSql([{ name: "body", type: "markdown" }], "m.id")).toBeNull();
  });
});
describe("who may open a private file", () => {
  it("unscoped staff open everything; visitors and submitters nothing", async () => {
    const s = await privateSite();
    for (const c of [admin(), ctxOf("hanako")]) expect((await findOpenMedia(c, s.photo))?.id).toBe(s.photo);
    for (const c of [pub(), ctxOf("sam")]) expect(await findOpenMedia(c, s.cv)).toBeNull();
    expect((await findOpenMedia(pub(), s.pub))?.id).toBe(s.pub);
  });
  it("a scoped editor opens what an entry of its scope holds, and its own uploads", async () => {
    const s = await privateSite();
    expect((await findOpenMedia(ctxOf("sae"), s.cv))?.id).toBe(s.cv);
    expect(await findOpenMedia(ctxOf("sae"), s.photo)).toBeNull();
    const own = await uploadMedia(ctxOf("sae"), { bytes: PNG, filename: "own.png" }, { private: true });
    expect((await findOpenMedia(ctxOf("sae"), own.id))?.id).toBe(own.id);
  });
  it("a reader opens files of published entries it reads, not of drafts, scheduled, expired or trashed ones", async () => {
    const s = await privateSite(); // quote is published in quotes (rui's scope)
    expect((await findOpenMedia(ctxOf("rui"), s.quotePdf))?.id).toBe(s.quotePdf);
    // unpublish, schedule (published_at in 2099), expire (unpublish_at past), trash the quote: each → null
  });
  it("only field values count: a Markdown mention, a revision or a field of a collection read as a visitor does not", async () => {
    // photo mentioned in news.body (public collection, read by rui as a visitor) and in an old revision of a quote → rui: null
  });
  it("hiddenMedia names what exists and may not be opened, nothing else", async () => {
    const s = await privateSite();
    expect(await hiddenMedia(ctxOf("sae"), [s.photo, s.cv, s.pub, "m_000000000000"])).toEqual(new Set([s.photo]));
  });
  it("a submitter writing may use only its own private uploads that no entry holds", async () => {
    // mediaOpenSql(ctxOf("sam"), { write: true }) over: its unused private upload → 1; the same once an entry holds it,
    // another user's private item, a public item → 0
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-access.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `media-access.ts` as in Interfaces. Readable collections: `listCollections(ctx)` filtered by `roleIn(ctx, c.name) !== "public"` and a non-null `mediaFieldSql`; the EXISTS is left out when none remain. Reader terms: `e.status = 'published' AND e.published_at <= ? AND (e.unpublish_at IS NULL OR e.unpublish_at > ?)` with `ctx.now()`.
- [ ] **Step 4: Run** `npx vitest run worker/test/media-access.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: one rule for who may open a private file` (+ trailer)

---

### Task 3: Signed links and serving private files

**Files:**
- Create: `worker/src/core/media-links.ts`, `worker/test/media-private-serve.test.ts`
- Modify: `worker/src/core/preview.ts` (export the HMAC helpers; token code uses them), `worker/src/core/media.ts` (`serveTarget` reads `private`, `serveMedia`), `worker/src/http/auth.ts` (`keyCaller`), `worker/src/index.ts` (`/media/:id/:filename?`)

**Interfaces:**
- Consumes: `findOpenMedia` (Task 2).
- Produces:
  - preview.ts: `hmacSign(ctx: Ctx, text: string): Promise<string>` (base64url) and `hmacVerify(ctx: Ctx, text: string, sig: string): Promise<boolean>` (strict base64url, constant-time `verify`).
  - media-links.ts: `MEDIA_LINK_DEFAULT_SECONDS = 3600`, `MEDIA_LINK_MAX_SECONDS = 604_800`; `mediaLinks(ctx: Ctx, items: { id: string; filename: string; version: number }[], seconds?: number): Promise<{ url: string; expiresAt: string }[]>` (in input order; one key import) — url `${mediaUrl(origin, m)}&exp=<exp>&sig=<hmac of media:<id>:<version>:<exp>>`; `verifyMediaLink(ctx: Ctx, id: string, version: string | null, exp: string | null, sig: string | null): Promise<number | null>` — seconds left, or null (missing part, `exp` not a whole number, past, bad signature).
  - auth.ts: `keyCaller(env: Env, origin: string, authorization: string | null, waitUntil?: (p: Promise<unknown>) => void): Promise<Ctx | null>` — the caller's context like `callerCtx` builds it, null for no, malformed, unknown, revoked or expired key; touches the key; consumes no write.
  - media.ts: `serveMedia(ctx: Ctx, id: string, req: ServeRequest, caller: () => Promise<Ctx | null>): Promise<Response>` with `ServeRequest = { version; range; ifRange; ifNoneMatch; head?; exp: string | null; sig: string | null }`. For a private item: a link that verifies and names a kept version (pinned) → `private, max-age=<left>`; else `caller()` and `findOpenMedia(caller, id)` → `private, no-store`; else the missing-file 404. The 304 comes only after access passed.

- [ ] **Step 1: Write the failing tests** (`SELF.fetch`; keys from `userKey`)

```ts
describe("serving a private file", () => {
  it("is 404 without a key, with a bad key and for a key that may not open it, like a missing file", async () => {
    const s = await privateSite();
    const missing = await SELF.fetch(`${ORIGIN}/media/m_000000000000/x.pdf`);
    for (const headers of [{}, { Authorization: "Bearer nonsense" }, { Authorization: `Bearer ${await key("sam")}` }, { Authorization: `Bearer ${await key("rui")}` }]) {
      const res = await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(await missing.clone().text());
    }
  });
  it("opens with a key that may open it, private and never cached by others", async () => {
    const res = await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers: { Authorization: `Bearer ${await key("sae")}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
  });
  it("private answers are never cacheable by others", async () => {
    // Range → 206, HEAD → 200 no body, If-None-Match with the ETag → 304: each Cache-Control starts with "private"
    // and a 304 without access is 404.
  });
  it("a signed link opens exactly what it was signed for, until it ends", async () => {
    const [link] = await mediaLinks(admin(), [{ id: s.cv, filename: "cv.pdf", version: 1 }]);
    const ok = await SELF.fetch(link.url);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toMatch(/^private, max-age=(359\d|3600)$/);
    await replaceMedia(admin(), s.cv, { bytes: PDF2, filename: "cv.pdf" });
    expect(new Uint8Array(await (await SELF.fetch(link.url)).arrayBuffer())).toEqual(PDF); // still version 1
    for (const bad of [link.url.replace(/sig=./, "sig=A"), link.url.replace(/exp=(\d+)/, (_, n) => `exp=${Number(n) + 1}`), link.url.replace("v=1", "v=2")]) {
      expect((await SELF.fetch(bad)).status, bad).toBe(404);
    }
    // a link of 1 s, with ctx.now() 2 s later → 404; the item trashed → 404; version 1 dropped past 10 versions → 404
  });
  it("public media is served as before, whatever key or signature is sent", async () => {
    // pub with Authorization "Bearer nonsense" → 200, Cache-Control "public, max-age=31536000, immutable" for ?v=1
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-private-serve.test.ts worker/test/preview.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** The route passes `exp`/`sig` from the query and `() => keyCaller(c.env, origin, c.req.header("Authorization") ?? null, waitUntil)`; `keyCaller` reuses `bearerHash`, `keyStatement`, `callerFromKeyRow`, `touchKey` (a malformed header is null, not a throw).
- [ ] **Step 4: Run** `npx vitest run worker/test/media-private-serve.test.ts worker/test/preview.test.ts worker/test/media.test.ts worker/test/media-versions.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: serve private files with a key or a signed link` (+ trailer)

---

### Task 4: Private files in answers, previews and public paths

**Files:**
- Modify: `worker/src/core/lookups.ts` (`lookupStatements`, `loadLookups`), `worker/src/core/present.ts` (`ApiMedia`, `presentMedia`, `presentMediaMap`, `presentable`, `presentEntries`, `presentWith`, `entryOut`, `PresentOpts.preview`), `worker/src/core/entries.ts` (every `lookupStatements` call passes the open SQL), `worker/src/core/batch.ts` (same), `worker/src/core/preview.ts` (`loadPreview`, `readEntryWithPreview` pass `preview: entryId`), `worker/src/http/routes.ts` and `worker/src/mcp/server.ts` (`await presentMedia`)
- Create: `worker/test/media-private-read.test.ts`

**Interfaces:**
- Consumes: `mediaOpenSql`, `OpenSql` (Task 2); `mediaLinks` (Task 3).
- Produces:
  - `lookupStatements(db: D1Database, ids: LookupIds, open: OpenSql): D1PreparedStatement[]` — the media statement becomes `SELECT m.* FROM media m WHERE m.deleted_at IS NULL AND m.id IN (SELECT value FROM json_each(?)) AND (<open.sql>)`; a media row the caller may not open is simply not found.
  - `loadLookups(ctx: Ctx, ids: LookupIds, opts?: { write?: boolean; grant?: string[] }): Promise<RefLookups>` — computes `mediaOpenSql` only when there are media ids.
  - `ApiMedia` gains `private: boolean` and `urlExpiresAt?: string`; `stableUrl: string | null`.
  - `presentMedia(ctx: Ctx, m: MediaRecord): Promise<ApiMedia>`; `presentMediaMap(ctx: Ctx, media: Map<string, MediaRecord>): Promise<Map<string, ApiMedia>>` (private items get a 1-hour link: `url`, `urlExpiresAt`, `stableUrl: null`); `presentMediaList` and `presentWith` become async; `PresentOpts.preview?: string` — the entry id whose own image/file field media is granted (`collectMediaIds` of that record only, never of expanded entries).

- [ ] **Step 1: Write the failing tests**

```ts
describe("private files in answers", () => {
  it("a key that may open it gets a 1-hour link and no stable URL", async () => {
    const s = await privateSite();
    for (const k of [K, await key("sae")]) {
      const cv = (await (await api("GET", `/api/applications/${s.app}`, { key: k })).json()).data.cv;
      expect(cv).toMatchObject({ id: s.cv, private: true, stableUrl: null });
      expect(cv.url).toMatch(new RegExp(`/media/${s.cv}/cv\\.pdf\\?v=1&exp=\\d+&sig=[A-Za-z0-9_-]+$`));
      expect(Date.parse(cv.urlExpiresAt) - Date.now()).toBeGreaterThan(3500_000);
      expect((await SELF.fetch(cv.url)).status).toBe(200);
    }
    expect((await (await api("GET", "/api/news", { key: K })).json()).items[0].data.image).toMatchObject({ private: false, stableUrl: expect.any(String) });
  });
  it("a key that may not open it reads it as a missing file", async () => {
    // news published with image: photo, read by: a visitor → data.image === null; rui (quotes only, news read as a visitor) → null;
    // ria (unscoped reader) → a link. An application with photos: [photo, pub] read by sae (may not open photo) → only pub remains
  });
  it("Markdown links to a private file become a link only for a key that may open it", async () => {
    // news.body "[cv](/media/<photo>/p.png)" with html=1: admin → html contains "sig="; visitor → the link as written, no "sig="
  });
  it("a preview opens the previewed entry's own files, and nothing of other entries", async () => {
    const { token } = await createPreviewUrl(admin(), "applications", s.app);
    const res = await api("GET", `/api/applications/${s.app}?preview=${token}`);
    expect((await res.json()).data.cv.url).toContain("sig=");
    expect((await loadPreview(pub(), token)).entry.data.cv).toMatchObject({ private: true });
    // a published news entry holding photo, read with the application's token → image null
  });
  it("public paths never carry a private file", async () => {
    // news (public) published with image: photo, a list item and a Markdown link to it; then:
    for (const body of [await (await SELF.fetch(`${ORIGIN}/feed/news`)).text(), await (await SELF.fetch(`${ORIGIN}/feed/sitemap.xml`)).text(),
      await (await api("POST", "/api/render", { key: K, body: newsPage() /* a render body for the news article, as render-endpoint.test.ts builds */ })).text(), JSON.stringify(await (await api("GET", "/api/news?html=1")).json())]) {
      expect(body).not.toContain("sig=");
      expect(body).not.toContain("p.png?v=");
    }
    // expand from a public collection's reference to a news entry: the expanded image is null for a visitor
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-private-read.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Every call site passes the read-mode `mediaOpenSql(ctx)` for now (Task 6 switches the write checks to `{ write: true }`). `presentable` signs once per answer through `presentMediaMap`; the rewritten Markdown uses each item's `url`, so an open private item gets its link and anything else stays as written.
- [ ] **Step 4: Run** `npx vitest run worker/test/media-private-read.test.ts worker/test/present.test.ts worker/test/preview.test.ts worker/test/feed.test.ts worker/test/render-endpoint.test.ts worker/test/entries.test.ts worker/test/batch.test.ts worker/test/mcp.test.ts` — Expected: PASS (media objects of public files gain `private: false`; update `toEqual` expectations that list every key).
- [ ] **Step 5: Commit** `feat: private files read as links for those who may open them, and as missing for anyone else` (+ trailer)

---

### Task 5: The `maxSize` field option

**Files:**
- Modify: `worker/src/core/types.ts` (`FieldDef.maxSize`), `worker/src/core/collection-def.ts` (zod `maxSize: z.number().int().positive().optional()`, `checkFields`), `worker/src/core/validate.ts` (`refs.uses` carries `maxSize`), `worker/src/core/write-plan.ts` (`refIssues`), `worker/src/mcp/server.ts` (`create_collection` field list text gains `maxSize?` and one clause on it)
- Test: `worker/test/collections.test.ts` (`describe("file fields")`), `worker/test/entries.test.ts` (new `describe("maxSize")`)

**Interfaces:**
- Produces: `FieldDef.maxSize?: number` (bytes; `file` and `image`, top level or in a list); `uses[].maxSize?: number`.

- [ ] **Step 1: Write the failing tests**

```ts
it("maxSize is a whole number of bytes on file and image fields only", async () => {
  await createCollection(admin(), { name: "a", fields: [{ name: "cv", type: "file", maxSize: 1000 }, { name: "p", type: "image", maxSize: 5 }] });
  await issueAt([{ name: "t", type: "text", maxSize: 10 }], "fields[0].maxSize", { message: "maxSize applies only to file and image fields" });
  await issueAt([{ name: "f", type: "file", maxSize: 0 }], "fields[0].maxSize");
  await issueAt([{ name: "f", type: "file", maxSize: 1.5 }], "fields[0].maxSize");
});
it("a write that puts a file over the field's maxSize is refused, at the field's path", async () => {
  // field p: image maxSize 10; a 67-byte PNG → 422
  expect(e.issues).toContainEqual({ path: "data.p", message: "media is larger than the field's maxSize (10 bytes)", expected: "media of at most 10 bytes", received: "67 bytes" });
  // inside a list item: path data.items[0].doc; at or under maxSize → saved
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/collections.test.ts worker/test/entries.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run worker/test/collections.test.ts worker/test/entries.test.ts worker/test/validate.test.ts worker/test/mcp.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: maxSize on file and image fields` (+ trailer)

---

### Task 6: Putting private files into entries

**Files:**
- Modify: `worker/src/core/entries.ts` (`checkBatch` asks write-mode lookups; `privateMediaWarnings`; `saveRow` adds them), `worker/src/core/batch.ts` (round trip 2 asks write-mode lookups; `batchWarnings` adds them)
- Create: `worker/test/media-private-write.test.ts`

**Interfaces:**
- Consumes: write-mode lookups (Task 4), `maxSize` (Task 5).
- Produces: `privateMediaWarnings(c: Collection, refs: ValidateResult["refs"], lk: RefLookups): string[]` — empty unless `c.public`; one text per `use` whose media is private, in the Rulings' words; a batch prefixes `items[<i>] (<slug or id>): `.

- [ ] **Step 1: Write the failing tests**

```ts
describe("putting private files into entries", () => {
  it("a scoped writer cannot grant itself a file it learned", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    const missing = await api("POST", "/api/applications", { key: sae, body: { data: { name: "x", photos: ["m_000000000000"] } } });
    const learned = await api("POST", "/api/applications", { key: sae, body: { data: { name: "x", photos: [s.photo] } } });
    expect(learned.status).toBe(422);
    expect((await learned.json()).error.issues[0].message).toBe((await missing.json()).error.issues[0].message); // "media not found (missing or in trash)"
    // the same through PATCH, POST /api/applications/batch, PUT on a single collection, and a revision restore that brings photo back
    expect((await api("POST", "/api/applications", { key: sae, body: { data: { name: "y", cv: s.cv } } })).status).toBe(201); // an entry of its scope holds cv
  });
  it("unscoped staff may put any private file anywhere", async () => { /* hanako puts photo into a draft → 201 */ });
  it("a submitter learns nothing about other files", async () => {
    const sam = await key("sam");
    const own = await uploadAs("u_sam", { private: true, bytes: PDF, filename: "cv.pdf" });
    const texts = [];
    for (const id of [s.photo /* another user's */, s.pub /* public */, s.cv /* used */, "m_000000000000"]) {
      const res = await api("POST", "/api/applications", { key: sam, body: { data: { name: "n", cv: id } } });
      expect(res.status).toBe(422);
      texts.push(JSON.stringify((await res.json()).error.issues.map((i) => [i.path, i.message])));
    }
    expect(new Set(texts).size).toBe(1);
    expect((await api("POST", "/api/applications", { key: sam, body: { data: { name: "n", cv: own } } })).status).toBe(201);
    expect((await api("POST", "/api/applications", { key: sam, body: { data: { name: "m", cv: own } } })).status).toBe(422); // now used
  });
  it("a private file in a public collection warns, naming the field path", async () => {
    const res = await api("POST", "/api/news", { key: K, body: { data: { title: "t", image: s.photo } } });
    expect((await res.json()).warnings).toEqual([`data.image holds private media ${s.photo}: visitors will not see it. If it belongs on the page, make it public (femtocms media update ${s.photo} --public).`]);
    // into applications (private): no warnings; batch item → "items[0] (<slug>): data.image holds …"
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-private-write.test.ts` — Expected: FAIL (no warnings; a submitter's public id still passes).
- [ ] **Step 3: Implement** write-mode lookups (`{ write: true }`) in `checkBatch`, `restoreRevision` (through `checkBatch`) and the batch's round trip 2, then `privateMediaWarnings` and its two callers.
- [ ] **Step 4: Run** `npx vitest run worker/test/media-private-write.test.ts worker/test/submitter.test.ts worker/test/batch.test.ts worker/test/revisions.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: only those who may open a private file can put it into an entry` (+ trailer)

---

### Task 7: Staff paths hide what they may not open

**Files:**
- Modify: `worker/src/core/media.ts` (`listMedia` WHERE, `findRow` → `findOpenMedia`), `worker/src/core/media-versions.ts` (`listVersions` signs private versions), `worker/src/core/trash.ts` (`trashedMedia`, `findItem` for media, `trashMediaMany`, `deleteMediaForGood`)
- Create: `worker/test/media-private-staff.test.ts`

**Interfaces:**
- Consumes: `mediaOpenSql`, `findOpenMedia`, `hiddenMedia` (Task 2); `mediaLinks` (Task 3).
- Produces: `getMediaRecord` (and so `updateMedia`, `listVersions`, replace targets) is `not_found` for a file the caller may not open; `listMedia` counts only what the caller may open (`offset`, `hasMore`, `total`); `listTrash` leaves hidden media out; `restoreFromTrash` and `media delete` treat hidden ids as missing (their existing not-found messages, nothing named).

- [ ] **Step 1: Write the failing tests**

```ts
describe("staff paths for a scoped editor", () => {
  it("the media list holds only what it may open, and pages count right", async () => {
    const s = await privateSite();
    const page = await listMedia(ctxOf("sae"), { limit: 1, total: true });
    expect(page.total).toBe(2); // cv and pub, not photo or the quote's pdf
    const ids = [...(await listMedia(ctxOf("sae"), { limit: 1 })).items, ...(await listMedia(ctxOf("sae"), { limit: 1, offset: 1 })).items].map((m) => m.id);
    expect(ids.sort()).toEqual([s.cv, s.pub].sort());
    expect((await listMedia(admin(), { total: true })).total).toBe(4);
  });
  it("versions of a file it may open come as links; of any other file not_found", async () => {
    expect((await listVersions(ctxOf("sae"), s.cv))[0]!.url).toContain("sig=");
    await expect(listVersions(ctxOf("sae"), s.photo)).rejects.toMatchObject({ code: "not_found", message: `Media "${s.photo}" not found` });
  });
  it("the trash, restore and delete treat a hidden file as missing", async () => {
    await trashMediaMany(admin(), [s.photo]);
    expect((await listTrash(ctxOf("sae"))).map((i) => i.id)).not.toContain(s.photo);
    await expect(restoreFromTrash(ctxOf("sae"), s.photo)).rejects.toMatchObject({ code: "not_found", message: `"${s.photo}" not found in the trash` });
    // a live hidden file: deleteMedia(sae, [photo2]) and { permanent: true } → not_found naming the id like a nonexistent one, never "forbidden … not yours"
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-private-staff.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** In `trashMediaMany` and `deleteMediaForGood`, hidden ids join the not-found list before `notOwn` runs.
- [ ] **Step 4: Run** `npx vitest run worker/test/media-private-staff.test.ts worker/test/media-permissions.test.ts worker/test/trash.test.ts worker/test/media-versions.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: staff media paths show only files the caller may open` (+ trailer)

---

### Task 8: Making a file public, log labels, and longer links

**Files:**
- Modify: `worker/src/core/media.ts` (`updateMedia`), `worker/src/core/activity.ts` (`ACTIONS` gains `"media.update"` after `"media.restore_version"`; `mediaLabelSql`), `worker/src/core/trash.ts` (`MEDIA_LABEL`, the media restore label), `worker/src/core/media-versions.ts` (log label), `worker/src/core/media-links.ts` (`createMediaLink`), `worker/src/http/routes.ts` (`PATCH /media/:id` reads `private`; `POST /media/:id/url` before the other `/media/:id` POST routes)
- Test: `worker/test/media-private-staff.test.ts` (new describes), `worker/test/activity.test.ts` (the action list)

**Interfaces:**
- Produces:
  - `updateMedia(ctx: Ctx, id: string, patch: { alt?: string; private?: unknown }): Promise<MediaRecord>` — `private: false` on a private item: one batch, `UPDATE media SET private = 0` guarded `AND private = 1` plus a `media.update` row (label the id, detail `{ "public": true }`) guarded by `changes() = 1`. `private: true` on a public item: `validation_failed`, issue `{ path: "private", message: "a public file cannot be made private" }`, hint `It was already served publicly, and copies may be cached for a year. Upload it again as private (media upload --private), put the new id where this one is used, then move this one to the trash.` A non-boolean: issue `private must be true or false`. `true` on a private item and `false` on a public one change nothing.
  - `mediaLabelSql(alias: string): string` — `CASE WHEN <a>.private = 1 THEN <a>.id ELSE substr(<a>.filename, 1, LABEL_MAX) END`.
  - `createMediaLink(ctx: Ctx, id: string, expires?: unknown): Promise<{ id: string; url: string; expiresAt: string }>` — `assertStaff`; `findOpenMedia` else `mediaNotFound`; a public item → `bad_request` `Media "<id>" is public: its url never ends`, hint `Use its url as it is (list_media); links that end are for private files.`; `expires` per the Rulings else `validation_failed` `{ path: "expires", message: "expires must be a duration such as 1h or 7d, or a number of seconds, from 1 second to 7 days" }`.
  - Route `POST /api/media/:id/url` (optional JSON body `{ expires? }`, unknown keys refused with `assertKnownKeys`).

- [ ] **Step 1: Write the failing tests**

```ts
describe("making a file public", () => {
  it("one way: private → public is logged by id; public → private is refused", async () => {
    const res = await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: false } });
    expect(await res.json()).toMatchObject({ private: false, stableUrl: expect.stringContaining(`/media/${s.photo}/`) });
    expect((await listActivity(admin(), {})).items[0]).toMatchObject({ action: "media.update", targetId: s.photo, label: s.photo, detail: { public: true } });
    const back = await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: true } });
    expect(back.status).toBe(422);
    expect((await back.json()).error).toMatchObject({ issues: [{ path: "private", message: "a public file cannot be made private" }] });
    expect((await api("PATCH", `/api/media/${s.cv}`, { key: await key("sae"), body: { private: false } })).status).toBe(403);
  });
  it("log rows name a private file by its id", async () => {
    // trash, restore, replace, restore_version and trash.empty of cv → label === cv's id; of pub → its filename
  });
});
describe("POST /api/media/<id>/url", () => {
  it("makes a link up to 7 days for a file the caller may open", async () => {
    const r = await (await api("POST", `/api/media/${s.cv}/url`, { key: K, body: { expires: "7d" } })).json();
    expect(Date.parse(r.expiresAt) - Date.now()).toBeGreaterThan(7 * 86400_000 - 5000);
    expect((await SELF.fetch(r.url)).status).toBe(200);
    for (const expires of ["8d", 604801, 0, "1w", "soon"]) expect((await api("POST", `/api/media/${s.cv}/url`, { key: K, body: { expires } })).status, String(expires)).toBe(422);
    expect((await api("POST", `/api/media/${s.pub}/url`, { key: K })).status).toBe(400);
    expect((await api("POST", `/api/media/${s.photo}/url`, { key: await key("sae") })).status).toBe(404);
    expect((await api("POST", `/api/media/${s.quotePdf}/url`, { key: await key("rui") })).status).toBe(403);
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-private-staff.test.ts worker/test/activity.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run worker/test/media-private-staff.test.ts worker/test/activity.test.ts worker/test/activity-content.test.ts worker/test/media.test.ts worker/test/http.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: make a private file public, id labels, and links up to 7 days` (+ trailer)

---

### Task 9: Uploads: `private=1`, `for=`, and submitter uploads

**Files:**
- Create: `worker/src/core/media-forms.ts`, `worker/test/media-forms.test.ts`
- Modify: `worker/src/core/media-upload.ts` (`prepare` lets a submitter through only with `opts.field`; `startUpload` takes `for`), `worker/src/http/routes.ts` (`POST /api/media`, `POST /api/media/uploads`)

**Interfaces:**
- Consumes: `maxSize` (Task 5), `UploadOptions.private` (Task 1). Task 10 adds the sweep call to `submitterUpload`.
- Produces (media-forms.ts):
  - `interface UploadField { collection: string; field: FieldDef }`
  - `resolveUploadField(ctx: Ctx, value: string): Promise<UploadField>` — `<collection>.<field>` (else `bad_request` `for must be <collection>.<field> (received "<value>")`); `assertInScope`; the collection by `getCollectionRow` (no visibility filter; missing → its `not_found`); a top-level field (else `bad_request` `There is no field "<f>" in <c>`), of type `file` or `image` (else `bad_request` `"<c>.<f>" is not a file or image field`).
  - `checkUploadFits(f: UploadField, file: { size: number; mimeType: string; filename: string }): void` — over `maxSize`: `payload_too_large` `The file is larger than <c>.<f> allows (maxSize <n> bytes)`; an image field and a non-image: `bad_request` `<c>.<f> takes images only`; a file field whose `accept` refuses it: `bad_request` `The file does not match <c>.<f>'s accept list (<list>)`.
  - `submitterUpload(ctx: Ctx, query: URLSearchParams, input: StreamInput | null): Promise<{ id: string }>` — `input` null (not a raw body): `forbidden` `A submitter key uploads only the file itself as the body`, hint `POST /api/media?filename=<name>&for=<collection>.<field> with the file as the body.`; no `for`: `forbidden` `A submitter key uploads a file only for a field: add for=<collection>.<field>`; any query name other than `filename`, `for`, `private=1` (and `_…`): `bad_request` `"<name>" cannot be used by a submitter key`; a field without `maxSize`: `forbidden` `"<c>.<f>" has no maxSize, so a form cannot upload into it`, hint `Set maxSize (bytes) on the field, so a form cannot fill the storage.`; then `checkUploadFits` with the declared length, `streamUpload(ctx, input, undefined, { private: true, field })` (never deduped).
- Routes: `POST /api/media` — a submitter goes to `submitterUpload` (answer `201 { id }`); staff: `private` from `onOff(query, "private")`, a JSON body with a `private` key → `bad_request` `Pass private=1 in the query, not in the body`; `for` with a raw body → `checkUploadFits(await resolveUploadField(…), { declared size, stored type, sanitized name })` before storing; `for` with `{ url }`/`{ base64 }` → `bad_request` `for works with a raw body or an upload session`. `POST /api/media/uploads` — `private` (boolean, else `validation_failed`) and `for` in the JSON body.

- [ ] **Step 1: Write the failing tests**

```ts
describe("staff uploads", () => {
  it("private=1 marks the upload; a private key in a JSON body is refused", async () => { /* raw, {base64}, session {private:true} → private: true; {base64, private:true} → 400 */ });
  it("for checks maxSize, type and accept before anything is stored", async () => {
    // 100001 bytes for=applications.cv → 413, and no new media row and no new R2 object; a PNG for=applications.cv → 400 accept;
    // a PDF for=applications.photos → 400 images only; for=applications.nope → 400; for=nope → 400; {url} with for → 400
  });
});
describe("submitter uploads", () => {
  it("a submitter's upload answers only its id, and the file is private and its own", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/media?filename=cv.pdf&for=applications.cv`, { method: "POST", headers: { Authorization: `Bearer ${sam}`, "Content-Type": "application/pdf" }, body: PDF });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["id"]);
    expect(await mediaRow(body.id)).toMatchObject({ private: 1, created_by: "u_sam" });
    // the same bytes again → a second id (no dedupe)
  });
  it("refuses what a form must not do", async () => {
    // no filename (JSON {base64}) → 403; no for → 403; for=quotes.pdf (outside scope) → 403; a field without maxSize → 403 with the hint;
    // private=0, alt=x, new=1 → 400 naming it; _t=1 → 201; Content-Length over maxSize → 413 and no R2 object written;
    // POST /api/media/uploads → 403
  });
  it("each upload is one counted write", async () => {
    // a submitter key with limits ["1/minute"]: first upload 201, second 429 rate_limited
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-forms.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `storeExactly` already refuses a body longer than its `Content-Length`, so checking the declared length against `maxSize` before storing is the whole size check.
- [ ] **Step 4: Run** `npx vitest run worker/test/media-forms.test.ts worker/test/media-upload.test.ts worker/test/submitter.test.ts worker/test/limits.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: private uploads, for=<collection>.<field>, and form uploads with a submitter key` (+ trailer)

---

### Task 10: The orphan sweep, prune and usage

**Files:**
- Modify: `worker/src/core/trash.ts` (`sweepOrphanUploads`, `SWEEP_BATCH`), `worker/src/core/media-forms.ts` (runs the sweep after a stored upload), `worker/src/core/media-usage.ts` (`pruneMedia` leaves form uploads out and sweeps on apply; `PruneResult.swept`; `Usage.media.orphans`)
- Test: `worker/test/media-forms.test.ts` (`describe("orphan sweep")`), `worker/test/media-usage.test.ts`

**Interfaces:**
- Produces:
  - `SWEEP_BATCH = 20`; `FORM_UPLOAD_SQL(alias: string): string` — `<a>.private = 1 AND <a>.created_by IN (SELECT id FROM users WHERE role = 'submitter')`.
  - `sweepOrphanUploads(ctx: Ctx): Promise<string[]>` — no role check (internal); up to 20 live form uploads with `created_at <= now − PRUNE_MIN_AGE_MS`, oldest first; those `mentionsOf` finds nowhere are moved by one guarded UPDATE (`AND mentionedNowhere(ids)`; if it changes fewer rows, the run stops and returns `[]`), their objects deleted, then their version and media rows. Returns the ids deleted.
  - `PruneResult.swept: string[]` (`[]` on a dry run); `Usage.media.orphans: Bucket`.

- [ ] **Step 1: Write the failing tests**

```ts
describe("orphan sweep", () => {
  it("deletes for good the form uploads no entry uses after an hour, 20 at a time", async () => {
    const form = (hoursAgo: number) => uploadAs("u_sam", { private: true, hoursAgo });
    const old = await Promise.all(Array.from({ length: 25 }, () => form(2)));
    const used = await form(2); // then put into an application entry
    const young = await form(0);
    const staffOrphan = await uploadAs("u_hanako", { private: true, hoursAgo: 2 });
    await submitUpload(sam); // runs one sweep
    expect(await liveIds(old)).toHaveLength(5);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(old.slice(0, 20))).first()).toEqual({ n: 0 });
    expect(await env.MEDIA.head(r2Key(old[0]))).toBeNull();
    for (const id of [used, young, staffOrphan]) expect(await mediaRow(id)).not.toBeNull();
  });
  it("a failing sweep never fails the upload", async () => { /* a sweep that throws (vi.spyOn) → the upload is still 201 */ });
});
// media-usage.test.ts
it("prune leaves form uploads to the sweep; apply sweeps them", async () => {
  const dry = await pruneMedia(admin(), {});
  expect(dry.items.map((i) => i.id)).not.toContain(orphan);
  expect(dry.swept).toEqual([]);
  expect((await pruneMedia(admin(), { apply: true })).swept).toEqual([orphan]);
});
it("usage counts form uploads no entry uses as orphans", async () => {
  expect((await getUsage(admin())).media.orphans).toEqual({ count: 1, bytes: PDF.byteLength });
  // and not in unused or recent; media.count and media.bytes include it
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/media-forms.test.ts worker/test/media-usage.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run worker/test/media-forms.test.ts worker/test/media-usage.test.ts worker/test/media-permissions.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: sweep form uploads that no entry uses after an hour` (+ trailer)

---

### Task 11: Export and import keep the mark

**Files:**
- Modify: `worker/src/core/transfer.ts` (`ExportData.media[].private`; export writes it; import validates an optional boolean and writes the column), `cli/src/commands/admin.ts` (`exportCmd` sends the key for private items)
- Test: `worker/test/transfer.test.ts`, `cli/test/admin.test.ts`

**Interfaces:**
- Produces: export media items carry `private: boolean` and their plain versioned `url`; import takes `private` absent (public) or boolean (else issue `media[i].private` `private must be true or false`); `ExportedMedia.private?: boolean`; `exportCmd` downloads an item with `private: true` with `Authorization: Bearer <profile key>` and every other item without a header.

- [ ] **Step 1: Write the failing tests**

```ts
it("the mark travels through export and import", async () => {
  const data = await exportData(admin());
  expect(data.media.find((m) => m.id === s.cv)).toMatchObject({ private: true, url: expect.stringMatching(/\?v=1$/) });
  // reset, import the same data (files uploaded first) → SELECT private FROM media WHERE id = cv → 1
  // media[0].private: "yes" → validation_failed at media[0].private
});
// cli/test/admin.test.ts
it("export downloads private files with the key and public ones without", async () => {
  // fake fetch records headers per url: the private item's request has Authorization "Bearer <key>", the public one none
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/transfer.test.ts cli/test/admin.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run worker/test/transfer.test.ts worker/test/round-trips.test.ts cli/test/admin.test.ts cli/test/deploy.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: export and import keep the private mark` (+ trailer)

---

### Task 12: MCP

**Files:**
- Modify: `worker/src/mcp/server.ts` (`upload_media` `private?`; `update_media` `alt` optional and `private?`; new `get_media_url` in `registerMediaTools` for every staff role; `list_media` description names `private`)
- Test: `worker/test/mcp.test.ts` (the tool lists at ~107 and ~653 gain `get_media_url`; new `describe("private files over MCP")`)

**Interfaces:**
- Consumes: `UploadOptions.private` (Task 1), `updateMedia` (Task 8), `createMediaLink` (Task 8).
- Produces: `upload_media { …, private?: boolean }` (description: `private: true makes the file private: only people who may read an entry that uses it, its uploader and staff without a scope can open it, and its url in answers is a link that ends after 1 hour. It can be made public later, never private again.`); `update_media { id, alt?, private?: boolean }` (`private: false` makes it public: one way); `get_media_url { id, expires?: string | number }`, `READ`, description `A link to a private file that works without a key until it ends (default 1 hour, at most 7 days: expires "12h", "7d" or seconds). Hand it to a person who should see the file; anyone with the link can open it until then.`

- [ ] **Step 1: Write the failing tests**

```ts
describe("private files over MCP", () => {
  it("upload_media private: true, then update_media private: false makes it public", async () => {
    const up = await call(await connect(K), "upload_media", { base64: PNG_B64, filename: "p.png", private: true });
    expect(up.structuredContent).toMatchObject({ private: true, stableUrl: null });
    const id = (up.structuredContent as { id: string }).id;
    expect((await call(await connect(K), "update_media", { id, private: false })).structuredContent).toMatchObject({ private: false });
    expect(errorOf(await call(await connect(K), "update_media", { id, private: true }))).toMatchObject({ code: "validation_failed" });
  });
  it("get_media_url answers a link for every staff role that may open the file", async () => {
    for (const client of [await connect(K), await connect(await userKey("contributor", "hanako"))]) {
      const r = await call(client, "get_media_url", { id: s.cv, expires: "7d" });
      expect((r.structuredContent as { url: string }).url).toContain("sig=");
    }
    expect(errorOf(await call(await connect(await key("sae")), "get_media_url", { id: s.photo }))).toMatchObject({ code: "not_found" });
  });
});
```

- [ ] **Step 2: Run** `npx vitest run worker/test/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Do not change `COMMON_NOTES`.
- [ ] **Step 4: Run** `npx vitest run worker/test/mcp.test.ts` — Expected: PASS, and `git status` shows no change under `worker/test/__snapshots__/`.
- [ ] **Step 5: Commit** `feat: private files over MCP (upload, make public, get_media_url)` (+ trailer)

---

### Task 13: CLI

**Files:**
- Modify: `cli/src/media-upload.ts` (`UploadFileOpts.private`: stream query `private=1`, session body `private: true`), `cli/src/commands/content.ts` (`media upload --private`, `media update --public`, `media url`, `media list` column, `storedText`, `pruneText`, `usageText`)
- Test: `cli/test/commands.test.ts` (`describe("media upload, replace, versions and restore")`, `describe("media prune / usage")`, new `describe("media url")`)

**Interfaces:**
- Produces: `MediaUploadOpts.private?: boolean` (`--url` sends query `private=1`); `mediaUpdate(client, id, opts: { alt?: string; public?: boolean })` (neither → `Nothing to change. Pass --alt <text> or --public`; `--public` sends `{ private: false }`); `mediaUrl(client: FemtoClient, id: string, opts: { expires?: string }): Promise<unknown>` (`POST /api/media/<id>/url`, `expires` as typed, a whole number as a number); `mediaUrlText(r: unknown): string` (`<url>\nWorks until <expiresAt>.`). Command `media url <id>` `--expires <12h|7d|seconds>` `A link to a private file that works without a key until it ends (default 1 hour, at most 7 days)`. `media list` gains a `private` column (`yes` / `-`) after `size`. `storedText` of a private item: `<verb>: <id> (version <n>, private)  <url>` then `The link works until <urlExpiresAt>; femtocms media url <id> makes a new one.` `pruneText` adds `Deleted for good <n> form upload(s) no entry used.` when `swept` is not empty; `usageText` adds a `form uploads` row from `media.orphans`.

- [ ] **Step 1: Write the failing tests**

```ts
it("upload --private sends private=1, in one request and in a session", async () => { /* recorder: query private "1"; session start body private: true */ });
it("update --public sends private: false; nothing to change is an error before any request", async () => { /* … */ });
it("media url sends expires as typed and prints the link and its end", async () => {
  const r = recorder({ "POST /api/media/m_000000000001/url": { id: "m_000000000001", url: "U", expiresAt: "T" } });
  await mediaUrl(r.client, "m_000000000001", { expires: "7d" });
  expect(r.calls[0]!.json).toEqual({ expires: "7d" });
  expect(mediaUrlText({ url: "U", expiresAt: "T" })).toBe("U\nWorks until T.");
});
it("prune and usage name swept form uploads", () => { /* pruneText({ applied: true, items: [], swept: ["m_1"], … }) contains "Deleted for good 1 form upload"; usageText shows "form uploads" */ });
```

- [ ] **Step 2: Run** `npx vitest run cli/test/commands.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run cli/test/commands.test.ts cli/test/output.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: femtocms media upload --private, update --public and media url` (+ trailer)

---

### Task 14: `guide form --attachments` and the README row

**Files:**
- Modify: `cli/src/commands/guide.ts` (`APPLICATION_DEFINITION`, `attachmentsGuide`, `guideText` option `attachments`, the `--attachments` option, the topic menu line, one line in `formGuide` pointing at it), `README.md` (row "A contact or application form")
- Test: `cli/test/guide.test.ts`

**Interfaces:**
- Produces: `APPLICATION_DEFINITION = { name: "applications", label: "Applications", public: false, description: …, fields: [name text required, email text required, cv file required accept ["application/pdf"] maxSize 10000000, message textarea] }`; `guideText(topic, site, opts?: { reservations?: boolean; attachments?: boolean })` — both options: `Choose one of --reservations and --attachments`; `--attachments` with a topic other than form: `--attachments works with guide form only`. The guide's steps: the definition, `users add apply-form --role submitter --collections applications`, `keys create apply-form --label "application form" --limit 5/minute --limit 100/day`, the server sample (upload the file with `for=applications.cv` as the raw body, then create the draft with `cv: id`; `413` and `400` answered as "Please check the file"), why `maxSize` and `accept`, that the file is private and an orphan is deleted after an hour (create the entry right after the upload), and how staff open it (`media url <id>`, or a key on the site's server). Menu line: `  femtocms guide form --attachments    a form with a file (a CV); the files stay private`. README row: `| A contact or application form, with private attachments such as a CV | \`npx femtocms guide form\` (\`--attachments\` for files) |`.

- [ ] **Step 1: Write the failing tests**

```ts
describe("femtocms guide form --attachments", () => {
  it("sets up a private applications collection, a submitter key and the two-step upload", () => {
    const text = guideText("form", LOCAL, { attachments: true });
    expect(text).toContain('"maxSize":10000000');
    expect(text).toContain("femtocms users add apply-form --role submitter --collections applications");
    expect(text).toContain("for=applications.cv");
    expect(text).toMatch(/cv: id|cv: up\.id/);
    expect(text).toMatch(/deleted .*an hour|after an hour/);
  });
  it("stays within 40 lines on every site, and its server code parses", () => { /* lineCount ≤ 40; new Function over the sample as the reservation test does */ });
  it("the options exclude each other and work with form only", () => { /* the two messages */ });
});
// the menu test gains /guide form --attachments +a form with a file/
```

- [ ] **Step 2: Run** `npx vitest run cli/test/guide.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run cli/test/guide.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `docs: guide form --attachments, and private attachments in the README` (+ trailer)

---

### Task 15: Reference and changelog

**Files:**
- Modify: `docs/reference.md`, `CHANGELOG.md`
- Test: none of its own (the full gate).

- [ ] **Step 1: reference.md.**
  - "Media and files": a `#### Private files` part after "Uploading": why (a CV, a quote for one client, internal minutes), the mark at upload (`private=1`, `--private`, `private: true`), who can open (the three rules, word for word with the spec, and what does not count), what everyone else gets (404 / missing), the answer shape (`private`, a 1-hour `url`, `urlExpiresAt`, `stableUrl: null`), opening with a key (`Authorization` on the media URL, `private, no-store`), links (1 hour by default, up to 7 days, `media url`, `get_media_url`, `POST /api/media/<id>/url`; they open the version they were made for; trashing ends them), Markdown links, previews, the one-way rule and `PATCH { "private": false }`, the warning in public collections, dedupe, labels in the activity log, **Cost** (one indexed query for scoped keys and readers; unscoped staff and visitors none).
  - Fields: `maxSize` (bytes, file and image, checked on every write and on uploads with `for`).
  - "Submitter": attachments (a field with `accept` and `maxSize`, the raw upload with `for=`, `201 { id }`, then the create with the id; only its own unused uploads; the sweep after an hour; `guide form --attachments`); the change for public media ids.
  - HTTP API: `private=1` and `for=` on `POST /api/media`, `private`/`for` in a session start, `PATCH /api/media/<id>` `private`, `POST /api/media/<id>/url`.
  - CLI and MCP tables: `media upload --private`, `media update --public`, `media url`; `upload_media private`, `update_media private`, `get_media_url`. Usage: `orphans`. Prune: `swept`.
  - "Export and import": private files travel with their mark; keep an export folder like a password. "Security notes": one line on private files and links. "Schema version": 13.
- [ ] **Step 2: CHANGELOG.md** — turn `## Unreleased` into `## 0.28.0` (no date), keep its Docs item, and add a lead paragraph (every file was public; a CV, a client's quote and internal minutes now stay with the people concerned), `### Added` (private files; links that end; submitter uploads with `for` and `maxSize`; `maxSize`; the sweep; `guide form --attachments`), `### Changed` (a submitter's entry may hold only its own unused private uploads; media objects gain `private`, and `stableUrl` is `null` for a private file; public uploads never dedupe against private items), `### Decisions` (this plan's Rulings, one line each), `### Action needed` (only: a form server that put existing public media ids into a submitter's draft must upload the file with `for=` instead), and "Migration: schema 13 adds `media.private` and `media_uploads.private`; existing media stay public. Run `femtocms upgrade`."
- [ ] **Step 3: Run** `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: all pass.
- [ ] **Step 4: Commit** `docs: private files in the reference and changelog` (+ trailer)

---

### Task 16: Version 0.28.0

**Files:**
- Modify: `package.json` (`"version": "0.28.0"`), `package-lock.json` lines 3 and 9, `cli/test/deploy.test.ts:1423-1425` (`is version 0.28.0`, `toBe("0.28.0")`)

- [ ] **Step 1: Edit** the four places; nothing else carries the version (`worker/src/version.ts` reads `package.json`). The CHANGELOG heading stays `## 0.28.0` without a date.
- [ ] **Step 2: Run** `npx vitest run cli/test/deploy.test.ts`, then `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: all pass.
- [ ] **Step 3: Commit** `chore: release 0.28.0` (+ trailer). Do not tag or push: the owner pushes `v0.28.0`.
