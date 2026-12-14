# Files (file fields, replace with stable URLs, large uploads) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make non-image files first-class in femtocms: an images-only `image` type and a new `file` type, replace with a URL that never changes (versioned URLs for pages, a stable URL for print), and uploads of any size streamed through the Worker.

**Architecture:** Schema 6 adds `media.version`, `media_versions` (one row per stored version, pointing at its R2 key) and `media_uploads` (multipart sessions). Serving reads `?v=<n>` to pick a version (immutable cache) or serves the latest (60 s cache, ETag, Range). Uploads stream into R2 (single request) or go up in fixed-size parts through the Worker (R2 multipart). The shared renderer (`worker/src/render/core.js`) learns file links; Markdown HTML has its `/media/<id>` URLs rewritten to the current versioned URL at present time.

**Tech Stack:** TypeScript, Cloudflare Workers (Hono), D1, R2 (incl. multipart), vitest (+ `@cloudflare/vitest-plugin` for `worker/test`, happy-dom for `worker/test-dom`), commander CLI, MCP SDK.

**Spec:** `docs/superpowers/specs/2026-12-15-femtocms-files-design.md` (40cf5f9). Read it first; it is the authority.

## Global Constraints

- Schema version 5 → 6, via a new `worker/migrations/0004_v6.sql` and `SCHEMA_VERSION = 6` in `worker/src/core/schema.ts` (keep them equal; update the comment that lists the files).
- Version-1 objects stay at `media/<id>` (`r2Key(id)`); nothing is copied by the migration. Later versions get a unique key `media-v/<id>/<sessionOrNewId>` (ruling below), so the `media/` prefix keeps holding exactly one object per item (`r2Sizes` in transfer.ts relies on it).
- `url` = `<origin>/media/<id>/<encoded filename>?v=<version>` → `Cache-Control: public, max-age=31536000, immutable`. `stableUrl` = `<origin>/media/<id>/<encoded filename>` → `Cache-Control: public, max-age=60`. Both carry `ETag: "<id>-v<version>"` and answer `If-None-Match` with 304.
- `Accept-Ranges: bytes` on media responses; a single range → 206 with `Content-Range`; multi-range → 200 full body; unsatisfiable → 416 with `Content-Range: bytes */<size>`.
- Keep the existing inline/attachment rule (`INLINE_SAFE`), `nosniff` and the RFC 5987 `Content-Disposition`.
- Kept versions per item: `MEDIA_VERSIONS_KEPT = 10` (newest by version number; the current one is never removed).
- Multipart part size: `UPLOAD_PART_SIZE = 33554432` (32 MiB). Sessions expire after 24 hours (`UPLOAD_TTL_MS = 86400000`).
- CLI streams a file in one request up to `STREAM_UPLOAD_MAX = 67108864` (64 MiB); larger files use a session.
- Buffered inputs keep the 20 MB cap (`MAX_MEDIA_BYTES`): multipart form `file`, JSON `{ base64 }`. Streamed inputs (raw body, URL import, parts) have no femtocms cap.
- Roles: upload (stream, session, URL, base64) = contributor and above (`assertStaff`). Replace and version restore = editor or admin (`assertCanChangeMedia`). Delete/prune/empty trash = admin, unchanged. Import into an empty site = admin, unchanged.
- `image` fields accept only media whose `mimeType` starts with `image/`. `file` fields accept any media, limited by `accept` when set (entries `type/subtype`, `type/*`, or `.ext`, case-insensitive).
- Renderer rule: a media value is an image when its `mimeType` starts with `image/`, or when it has no string `mimeType` (older payloads and fixtures).
- Size label format = the CLI's `humanBytes` (`0 B`, `1023 B`, `1.5 KB`, `8.4 MB`, `3.0 GB`, rounding picks the unit).
- Code, docs and messages in English. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Gate before the final review: `npm run build:worker && npm run typecheck && npm test && npm run build`.

## Review Focus

1. A request for an old `?v=` after that version was pushed out of the 10 kept → serves the latest version with the 60 s cache, never 404 (Task 3 test `old version that is gone serves the latest with the short cache`).
2. Two replaces of the same item at the same time → both complete, versions are N+1 and N+2, no R2 key is shared by accident or orphaned (Task 5 test `concurrent replaces get distinct versions and keys`).
3. A restore that points a new version at an old version's R2 key, then retention pushes the old row out → the object stays because another row still uses it (Task 5 test `retention keeps an object another version still points at`).
4. A multipart session whose part sizes are wrong (a middle part shorter than 32 MiB, or a part number beyond `partCount`) → 400 naming the expected size; complete with a missing part → 400 listing the missing parts (Task 4 tests).
5. Markdown with a media URL of another site, a trashed media id, or a URL in text (not in `href`/`src`) → left untouched (Task 7 test `rewriteMediaLinks leaves foreign, unknown and text URLs alone`).

---

### Task 1: Schema 6 — versions and upload sessions

**Files:**
- Create: `worker/migrations/0004_v6.sql`
- Modify: `worker/src/core/schema.ts` (`SCHEMA_VERSION`, comment), `worker/src/core/types.ts` (`MediaRecord` + `version`), `worker/src/core/media.ts` (`MediaRow`, `toRecord`, `uploadMedia` writes the version-1 row), `worker/src/core/transfer.ts` (import writes version-1 rows), `worker/src/core/ids.ts` (`newId` accepts `"s"`)
- Test: `worker/test/migrations.test.ts`, `worker/test/media.test.ts`, `cli/test/schema-check.test.ts`

**Interfaces:**
- Produces: tables `media_versions(media_id TEXT, version INTEGER, r2_key TEXT, filename TEXT, mime_type TEXT, size INTEGER, width INTEGER, height INTEGER, created_at TEXT, created_by TEXT, PRIMARY KEY(media_id, version))` and `media_uploads(id TEXT PRIMARY KEY, r2_key TEXT, r2_upload_id TEXT, media_id TEXT, purpose TEXT /* 'new' | 'replace' | 'import' */, filename TEXT, mime_type TEXT, size INTEGER, part_size INTEGER, parts TEXT /* JSON [{n, etag}] */, alt TEXT, created_by TEXT, created_at TEXT, expires_at TEXT)`; column `media.version INTEGER NOT NULL DEFAULT 1`.
- Produces: `MediaRecord.version: number`; `versionKey(id: string, tag: string): string` → `media-v/<id>/<tag>` in `media.ts`; `newId("s")` → `s_` + 12 chars.

- [ ] **Step 1: Failing tests**
  - `migrations.test.ts`: `schema 5 → 6 adds media_versions rows pointing at existing objects` — seed a v5 database with two media rows, apply migrations, expect `settings.schema_version = '6'`, `media.version = 1` for both, and `media_versions` rows `{version: 1, r2_key: 'media/<id>', filename, mime_type, size, width, height, created_at}` equal to the media rows.
  - `media.test.ts`: `upload writes version 1` — after `uploadMedia`, `media_versions` has one row with `r2_key = 'media/<id>'` and the record has `version: 1`.
  - `schema-check.test.ts`: the existing version assertions move from 5 to 6 (a v5 database is "upgradable").
- [ ] **Step 2: Run** `npx vitest run worker/test/migrations.test.ts worker/test/media.test.ts cli/test/schema-check.test.ts` — Expected: FAIL (no table / version 5).
- [ ] **Step 3: Implement** the migration (`ALTER TABLE media ADD COLUMN version …`, both tables, `INSERT INTO media_versions SELECT id, 1, 'media/' || id, filename, mime_type, size, width, height, created_at, NULL FROM media`, index `media_uploads(expires_at)`, `UPDATE settings SET value = '6' …`), bump `SCHEMA_VERSION`, write the version-1 row in `uploadMedia` (same batch as the media row) and in `importData`'s media insert (transfer.ts), add `"s"` to `newId`.
- [ ] **Step 4: Run** the same command — Expected: PASS. Then `npm test` — Expected: all pass (fix fixtures that count tables or pin the schema version).
- [ ] **Step 5: Commit** `feat: schema 6 keeps media versions and upload sessions`

### Task 2: `image` is images only; new `file` type with `accept`

**Files:**
- Modify: `worker/src/core/types.ts` (`FieldType` + `"file"`, `FieldDef.accept?: string[]`), `worker/src/core/collection-def.ts` (`FIELD_TYPES`, `accept` in `fieldSchema`, `checkFields`: `accept` only on `file`, each entry valid), `worker/src/core/validate.ts` (`file` checker = `image` checker; `refs.uses`), `worker/src/core/entries.ts` (`assertRefs` checks MIME), `worker/src/core/present.ts` (`collectMediaIds`, `shapeData` treat `file` like `image`), `worker/src/core/query.ts:147`, `worker/src/core/transfer.ts:70,84`, `worker/src/public/preview-page.ts:23`, `cli/src/commands/content.ts:189` (`--set` for `file`), `worker/src/core/media-usage.ts` (`imageFieldIssues`), `worker/src/http/routes.ts` (usage), `cli/src/commands/deploy.ts` (upgrade prints issues)
- Test: `worker/test/validate.test.ts`, `worker/test/collections.test.ts`, `worker/test/entries.test.ts`, `worker/test/media-usage.test.ts`, `worker/test/present.test.ts`, `cli/test/deploy.test.ts`

**Interfaces:**
- Produces: `ValidateResult["refs"].uses: { id: string; path: string; kind: "image" | "file"; accept?: string[] }[]` (kept alongside `media`/`paths`).
- Produces: `acceptMatches(accept: string[], mimeType: string, filename: string): boolean` in `worker/src/core/media.ts`.
- Produces: `imageFieldIssues(ctx: Ctx): Promise<{ collection: string; entry: string; field: string; mediaId: string; mimeType: string }[]>` in `media-usage.ts`; `GET /api/usage` returns it as `imageFieldIssues`.

- [ ] **Step 1: Failing tests**
  - `collections.test.ts`: `file field with accept is accepted`; `accept on a non-file field is rejected` (issue path `fields[0].accept`); `accept entries must be type/subtype, type/* or .ext` (`"pdf"` rejected); `changing an image field to file is allowed`.
  - `validate.test.ts` / `entries.test.ts`: `image field rejects a PDF` (issue message `media is not an image`, expected `image media id`); `file field accepts a PDF`; `file field with accept ["application/pdf"] rejects a PNG` (message names the accept list); `accept ".zip" matches by extension`; `publishing an entry that still holds a PDF in an image field fails with a hint to change the field to file` (hint text contains `change the field's type to "file"`).
  - `present.test.ts`: `file values read back as media objects` (same shape as image values, `null` when trashed, removed in `multiple`).
  - `media-usage.test.ts`: `imageFieldIssues lists image fields holding non-images` (collection, entry id, field, mediaId, mimeType; lists included).
  - `deploy.test.ts`: `upgrade prints image fields that hold non-image files` (output contains the collection/entry/field and `change the field to "file"`; upgrade still succeeds).
- [ ] **Step 2: Run** `npx vitest run worker/test/collections.test.ts worker/test/validate.test.ts worker/test/entries.test.ts worker/test/present.test.ts worker/test/media-usage.test.ts cli/test/deploy.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `assertRefs` selects `id, mime_type, filename` for `refs.media`, then checks each `refs.uses` entry: `kind === "image"` needs `image/*`; `kind === "file"` with `accept` needs `acceptMatches`. Issue `path` = the use's path. Upgrade: after the Worker is updated, `runUpgrade` calls `GET /api/usage` and logs each issue on one line plus one hint line; it never fails the upgrade.
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: image fields take images only; file fields take any file (accept)`

### Task 3: Serving — versioned and stable URLs, ETag/304, Range

**Files:**
- Modify: `worker/src/core/present.ts` (`mediaUrl` → versioned, new `mediaStableUrl`, `ApiMedia` + `stableUrl`, `version`), `worker/src/core/media.ts` (`serveMedia`), `worker/src/index.ts:60` (pass `v`, `Range`, `If-None-Match`; HEAD)
- Test: `worker/test/media.test.ts`, `worker/test/present.test.ts`

**Interfaces:**
- Consumes: Task 1 tables.
- Produces: `mediaUrl(origin: string, m: { id: string; filename: string; version: number }): string` (with `?v=`); `mediaStableUrl(origin: string, m: { id: string; filename: string }): string`; `ApiMedia` gains `stableUrl: string; version: number`.
- Produces: `serveMedia(ctx: Ctx, id: string, req: { version: string | null; range: string | null; ifNoneMatch: string | null; head?: boolean }): Promise<Response>`.

- [ ] **Step 1: Failing tests** (`media.test.ts`, through `SELF.fetch` like the existing serve tests)
  - `versioned URL is immutable`: `GET url` → 200, `Cache-Control` `public, max-age=31536000, immutable`, `ETag` `"<id>-v1"`.
  - `stable URL serves the latest with a 60 second cache`: `GET stableUrl` → `public, max-age=60`, same ETag.
  - `If-None-Match answers 304` (both URLs, no body).
  - `old version that is gone serves the latest with the short cache` (`?v=99`).
  - `filename segment is ignored` (`/media/<id>/other.pdf` serves the item).
  - `single range answers 206`: `Range: bytes=2-5` → 206, `Content-Range: bytes 2-5/<size>`, body = bytes 2..5, `Content-Length: 4`; `bytes=-3` → last 3 bytes; `bytes=4-` → from 4.
  - `multi-range answers 200 with the full body`; `unsatisfiable range answers 416` with `Content-Range: bytes */<size>`.
  - `HEAD returns headers without a body`.
  - `present.test.ts`: `media objects carry url with ?v=, stableUrl and version`.
- [ ] **Step 2: Run** `npx vitest run worker/test/media.test.ts worker/test/present.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Look up the media row and, when `v` is a positive integer, its `media_versions` row; serve that row's `r2_key` (immutable) or the current version (short cache). Use `bucket.get(key, { range })` for ranges. Update every `mediaUrl` caller to pass `version` (export, MCP, preview).
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS (update fixtures/assertions that pinned the old `url`).
- [ ] **Step 5: Commit** `feat: media URLs are versioned (immutable) with a stable latest URL; ETag, 304 and Range`

### Task 4: Streaming upload, multipart sessions, streamed URL import

**Files:**
- Create: `worker/src/core/media-upload.ts`
- Modify: `worker/src/core/media.ts` (`importMediaFromUrl` streams; `imageSize` from a head buffer), `worker/src/http/routes.ts` (raw-body `POST /api/media`, `/api/media/uploads…` routes before `/media/:id` routes)
- Test: `worker/test/media-upload.test.ts` (new), `worker/test/http.test.ts`

**Interfaces:**
- Produces (in `media-upload.ts`):
  - `streamUpload(ctx: Ctx, input: { body: ReadableStream<Uint8Array>; size: number; filename: string; mimeType?: string; alt?: string }, target?: { replace: string }): Promise<MediaRecord>`
  - `startUpload(ctx: Ctx, input: { filename: string; mimeType?: string; size: number; alt?: string; replace?: string; importId?: string }): Promise<{ uploadId: string; partSize: number; partCount: number }>`
  - `putPart(ctx: Ctx, uploadId: string, n: number, body: ReadableStream<Uint8Array>, length: number): Promise<{ n: number }>`
  - `uploadStatus(ctx: Ctx, uploadId: string): Promise<{ uploadId: string; partSize: number; partCount: number; parts: number[] }>`
  - `completeUpload(ctx: Ctx, uploadId: string): Promise<MediaRecord>`; `abortUpload(ctx: Ctx, uploadId: string): Promise<void>`
  - `peekHead(body: ReadableStream<Uint8Array>, bytes: number): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array> }>` (head for `imageSize`, body replays everything)
- Routes: `POST /api/media?filename=<name>[&alt=]` with a raw body (any `Content-Type` other than `multipart/form-data` and `application/json`; `Content-Length` required); `POST /api/media/uploads` (JSON); `GET /api/media/uploads/:uploadId`; `PUT /api/media/uploads/:uploadId/parts/:n` (raw, `Content-Length` required); `POST /api/media/uploads/:uploadId/complete`; `DELETE /api/media/uploads/:uploadId`.
- Rulings: session ownership is checked by `ctx.user.id` (ctx carries no key id); `replace` sessions need `assertCanChangeMedia`; `importId` sessions need admin and `assertEmptySite` and write `media/<importId>` (version 1); expired sessions (`expires_at < now`) are aborted (`R2 abort`) and deleted when any `startUpload` runs.

- [ ] **Step 1: Failing tests** (`media-upload.test.ts`)
  - `raw POST streams a file and returns the media record` (201, size/mime from headers, dimensions for a PNG).
  - `raw POST without filename is 400` (hint shows `POST /api/media?filename=`); `raw POST without Content-Length is 400 bad_request` (hint: send the file with its length, e.g. curl --data-binary @file).
  - `a raw POST larger than 20 MB is accepted` (25 MiB body; the buffered paths still refuse 25 MiB with `payload_too_large`).
  - `session: start → parts → complete creates the item` (3 parts of `partSize` except a short last one; complete → media record with the total size; `media_uploads` row gone).
  - `session status lists stored parts so a client can resume`.
  - `a middle part of the wrong size is 400 naming the expected size`; `part number above partCount is 400`; `complete with a missing part is 400 listing the missing parts`.
  - `another user cannot use the session` (403/404 — not found for others, assert `not_found`).
  - `abort removes the session`; `an expired session is cleaned up when a new one starts`.
  - `URL import streams a large file` (mock fetch returning 30 MiB with Content-Length → stored, size 30 MiB).
  - `http.test.ts`: `upload routes are not read as media ids` (`GET /api/media/uploads/<id>` hits the session route).
- [ ] **Step 2: Run** `npx vitest run worker/test/media-upload.test.ts worker/test/http.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** with `bucket.put(key, body)` for known lengths and `bucket.createMultipartUpload` / `resumeMultipartUpload(...).uploadPart` / `complete` / `abort` for sessions; record `{ n, etag }` in `media_uploads.parts`; on complete, write the media row (+ version row) for `new`/`import`, or hand off to Task 5's `addVersion` for `replace` (stub it as `addVersion` in `media-versions.ts` returning the record; Task 5 fills retention). URL import: known `Content-Length` → `streamUpload`; unknown → buffer up to 32 MiB chunks into an internal session (no D1 row needed; keep it in memory of the request).
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: stream uploads into R2 and upload large files in parts`

### Task 5: Replace, versions, restore, retention; trash, usage, prune

**Files:**
- Create: `worker/src/core/media-versions.ts`
- Modify: `worker/src/http/routes.ts` (`POST /api/media/:id/replace`, `GET /api/media/:id/versions`, `POST /api/media/:id/versions/:n/restore`), `worker/src/core/trash.ts` (`deleteMediaObjects` deletes every version key; `emptyTrash` deletes `media_versions` rows), `worker/src/core/transfer.ts` (`resetSite`/import cleanup cover version keys), `worker/src/core/media-usage.ts` (`getUsage`: versions and uploads counted, `storageWarning`)
- Test: `worker/test/media-versions.test.ts` (new), `worker/test/trash.test.ts`, `worker/test/media-usage.test.ts`

**Interfaces:**
- Produces: `addVersion(ctx: Ctx, id: string, v: { r2Key: string; filename: string; mimeType: string; size: number; width: number | null; height: number | null }): Promise<{ media: MediaRecord; warning?: string }>`; `replaceMedia(ctx: Ctx, id: string, input: UploadInput | { url: string; filename?: string } | StreamInput): Promise<{ media: MediaRecord; warning?: string }>`; `listVersions(ctx: Ctx, id: string): Promise<{ version: number; filename: string; mimeType: string; size: number; createdAt: string; createdBy: string | null; current: boolean }[]>`; `restoreVersion(ctx: Ctx, id: string, n: number): Promise<MediaRecord>`.
- Rulings: restore adds version N+1 whose `r2_key` is version n's key (no copy); retention deletes an R2 object only when no remaining `media_versions` row uses that key; a replace's new key is `versionKey(id, newId("s"))`, so concurrent replaces never collide; version numbers are assigned in the completing statement (`MAX(version)+1`).
- Usage: `media` bytes = sum of all kept version sizes (distinct keys) + in-progress uploads' declared sizes; `storageWarning: true` at ≥ 80 % of 10 GB (8000000000 bytes, matching the CLI's "10 GB").

- [ ] **Step 1: Failing tests** (`media-versions.test.ts`)
  - `replace keeps the id and bumps the version` (url `?v=2`, stableUrl serves the new bytes, `?v=1` still serves the old bytes).
  - `replace can rename the file` (`/media/<id>/old-name.pdf` still serves the latest).
  - `an image can only be replaced by an image` (400 `conflict`/`bad_request` naming both types); `a PDF replaced by a DOCX returns a warning naming the new type`.
  - `a contributor cannot replace or restore` (forbidden); `an editor can`.
  - `restore makes a new version with the old bytes` (versions 1,2 → restore 1 → version 3 has version 1's key; history lists 3,2,1).
  - `retention keeps the newest 10 versions and deletes older objects` (12 replaces → 10 rows; the two oldest keys gone from R2).
  - `retention keeps an object another version still points at` (restore of v1 then push v1's row out → object `media/<id>` remains).
  - `concurrent replaces get distinct versions and keys` (two `replaceMedia` in `Promise.all` → versions 2 and 3, distinct keys).
  - `replace does not change entries or fire the webhook`.
  - `trash.test.ts`: `emptying the trash deletes every version object and row`.
  - `media-usage.test.ts`: `usage counts all versions and in-progress uploads`; `storageWarning at 80 % of 10 GB`; `prune still treats file fields as uses`.
- [ ] **Step 2: Run** `npx vitest run worker/test/media-versions.test.ts worker/test/trash.test.ts worker/test/media-usage.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the functions and routes (replace accepts the same body forms as `POST /api/media`: raw stream with `?filename=`, JSON `{ url }`, JSON `{ base64, filename }`; large replaces use `POST /api/media/uploads` with `replace`).
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: replace media keeping its id, with versions, restore and retention`

### Task 6: Export, import and local → production transfer for large files

**Files:**
- Modify: `cli/src/commands/admin.ts` (`exportCmd` streams each file to disk; `importCmd` uploads via the shared CLI upload helper from Task 8 with `importId`), `worker/src/http/routes.ts` (`PUT /api/media/:id` streams without the 20 MB cap), `worker/src/core/transfer.ts` (export lists the current version: `filename`, `mimeType`, `size`, `url`), `cli/src/commands/deploy-local.ts` (no change expected beyond using the new helpers — verify)
- Test: `cli/test/admin.test.ts`, `worker/test/transfer.test.ts`

**Interfaces:**
- Consumes: Task 4 routes (`importId` sessions), Task 8 `uploadFile` helper (build Task 8 before this task if executing in order — see ordering note below).
- Produces: export `media[]` entries `{ id, filename, mimeType, size, width, height, alt, createdAt, url }` of the current version; import creates version 1.

- [ ] **Step 1: Failing tests**
  - `transfer.test.ts`: `PUT /api/media/<id> accepts a 25 MiB raw body on an empty site`; `export lists only the current version of a replaced file`; `import of a replaced file creates version 1 with the current bytes`.
  - `admin.test.ts`: `export writes a large file without buffering it` (mock fetch returns a stream of 40 MiB; file size on disk matches); `import sends files over 64 MiB in parts` (mock client records `POST /api/media/uploads` with `importId`, part PUTs, complete).
- [ ] **Step 2: Run** `npx vitest run worker/test/transfer.test.ts cli/test/admin.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: export, import and deploy transfer move large files`

### Task 7: Rendering — file links, media elements, size labels, Markdown media URLs

**Files:**
- Modify: `worker/src/render/core.js` (`isImage`, `sizeLabel`, `bindField` for `A`/`AUDIO`/`VIDEO`/`SOURCE` and `.size`, `defaultTemplate` file links and order), `worker/src/render/head.ts` (`imageOf` takes the first image by MIME), `worker/src/core/markdown.ts` (`rewriteMediaLinks`), `worker/src/core/present.ts` (collect ids from Markdown; rewrite `html.<field>`), `worker/src/core/feed.ts` (rewrite feed bodies), `cli/src/commands/check.ts` (warn on `<img data-field>` bound to a `file` field)
- Create: `spec/render/file-link.json`, `spec/render/file-template.json`, `spec/render/file-media-elements.json`
- Test: `worker/test-dom/render-core.test.ts`, the fixture runners (unchanged code), `worker/test/present.test.ts`, `worker/test/feed.test.ts`, `cli/test/check.test.ts`

**Interfaces:**
- Produces (core.js, internal): `isImage(v)`, `sizeLabel(bytes: number): string` (same output as `humanBytes`).
- Produces: `rewriteMediaLinks(html: string, urls: Map<string, string>, origin: string): string` in `markdown.ts` — rewrites only `href="…"` and `src="…"` values that are `<origin>/media/<id>[/…][?…]` or `/media/<id>[/…][?…]` with `<id>` in `urls`.
- Behavior (from the spec): built-in markup renders non-image media as `<a class="fcms-file" href="<url>"><span class="fcms-file-name">…</span> <span class="fcms-file-size">1.2 MB</span></a>` with `data-field`; article default fields add non-image media fields after the Markdown fields; `<img data-field>` removes the node for non-image media; `<a data-field>` sets `href` (and the filename as text when the element is empty); `<audio|video|source data-field>` set `src`; `data-field="<media>.size"` prints `sizeLabel`.

- [ ] **Step 1: Failing tests**
  - Fixtures (run by all three runners): `file-link.json` (list with a `file` field holding a PDF → `fcms-file` link with filename and `1.2 MB`; an image in a file field → `<img>`); `file-template.json` (`<a data-field="pdf"></a>` gets href + filename; `<a data-field="pdf">Download</a>` keeps its text; `<span data-field="pdf.size">` → `1.2 MB`; `<img data-field="pdf">` removed); `file-media-elements.json` (`<video data-field="clip">` and `<source data-field="clip">` get `src`).
  - `render-core.test.ts`: `sizeLabel matches humanBytes` (the 7 values from `cli/test/commands.test.ts` "humanBytes"); `media without mimeType counts as an image`.
  - `present.test.ts`: `Markdown media links are rewritten to the current versioned URL` (absolute on the CMS origin and root-relative; after a replace the html shows `?v=2`); `rewriteMediaLinks leaves foreign, unknown and text URLs alone`.
  - `feed.test.ts`: `feed bodies carry versioned media URLs`.
  - `check.test.ts`: `img bound to a file field warns`.
- [ ] **Step 2: Run** `npx vitest run worker/test-dom worker/test/site-render.test.ts worker/test/present.test.ts worker/test/feed.test.ts cli/test/check.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; run `npm run build:worker` so embed.client.js includes the change.
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS (existing fixtures unchanged).
- [ ] **Step 5: Commit** `feat: render files as links and media elements; Markdown follows replaced files`

### Task 8: CLI — upload any size, replace, versions, restore

**Files:**
- Create: `cli/src/media-upload.ts`
- Modify: `cli/src/commands/content.ts` (`mediaUpload` uses the helper; new `media replace`, `media versions`, `media restore`; `usageText` shows versions/uploads and the warning; `--resume`), `cli/src/client.ts` (stream bodies: `duplex: "half"`, `Content-Length`)
- Test: `cli/test/commands.test.ts`, `cli/test/client.test.ts`

**Interfaces:**
- Produces: `uploadFile(client: FemtoClient, path: string, opts: { filename?: string; alt?: string; replace?: string; importId?: string; resume?: string; onProgress?: (sent: number, total: number) => void }): Promise<unknown>` — ≤ `STREAM_UPLOAD_MAX` → one raw request (`POST /api/media?filename=` or `/api/media/<id>/replace?filename=`, or `PUT /api/media/<importId>?filename=`); larger → session with parts read by offset (`fs.read` into a buffer of `partSize`), each part retried up to 3 times; with `resume`, `GET` the session and skip stored parts.
- Produces: `mediaReplace(client, id: string, path: string | undefined, opts: { url?: string; filename?: string }): Promise<unknown>`, `mediaVersions(client, id)`, `mediaRestore(client, id, opts: { version: string })`.
- CLI surface: `media upload <file> [--alt] [--filename] [--resume <uploadId>]`, `media upload --url <url>`, `media replace <id> <file>|--url <url> [--filename]`, `media versions <id>`, `media restore <id> --version <n>`. Progress goes to stderr only on a TTY and never with `--json`. On a failed session upload the error prints the `uploadId` and the `--resume` command.

- [ ] **Step 1: Failing tests** (`commands.test.ts` with the existing mock client pattern)
  - `upload of a small file is one raw POST with filename and Content-Length`.
  - `upload of a 70 MiB file uses a session with 32 MiB parts` (3 part PUTs of 33554432, 33554432, 6291456 bytes, then complete).
  - `a failed part is retried up to 3 times, then the error names the uploadId and --resume`.
  - `--resume skips parts the server already has`.
  - `media replace sends the file to /api/media/<id>/replace`; `media replace --url sends JSON { url }`.
  - `media versions prints version, filename, size and the current marker`; `media restore --version 2 posts to /versions/2/restore`.
  - `usageText shows versions, uploads and the 80 % warning`.
  - `client.test.ts`: `stream bodies are sent with duplex half and Content-Length`.
- [ ] **Step 2: Run** `npx vitest run cli/test/commands.test.ts cli/test/client.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): upload any size with resume; replace, versions and restore`

**Ordering note:** execute Task 8 before Task 6 (Task 6's import uses `uploadFile`). Numbering is kept so the spec's phases read in order.

### Task 9: MCP tools

**Files:**
- Modify: `worker/src/mcp/server.ts` (`upload_media` description; new `replace_media`, `list_media_versions`, `restore_media_version`; `STEP_DRAFT` and the field-type list mention `file`)
- Test: `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: Task 5 `replaceMedia`, `listVersions`, `restoreVersion`.
- Tools: `replace_media { id, url? | base64? + filename?, mimeType? }` (editor/admin only, registered like `update_media`); `list_media_versions { id }` (staff); `restore_media_version { id, version }` (editor/admin). Descriptions: base64 is for files up to 20 MB; larger local files go through the CLI (`femtocms media upload` / `media replace`); share `stableUrl` for print and QR codes, use `url` in pages.

- [ ] **Step 1: Failing tests:** `contributor sees no replace_media or restore_media_version`; `editor replaces by URL and gets version 2`; `list_media_versions lists versions`; `restore_media_version restores`; `upload_media description says 20 MB for base64 and points large files to the CLI`; `field type list names file`.
- [ ] **Step 2: Run** `npx vitest run worker/test/mcp.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcp): replace media, list and restore versions`

### Task 10: Docs, guide, CHANGELOG

**Files:**
- Modify: `docs/reference.md` (field types table: `image` images only, `file` + `accept`; Media section: versions, replace, stable vs versioned URL, Range, retention 10, uploads and sessions, limits and the 10 GB note; HTTP/CLI/MCP tables; Embed/Templates: `<a>`, `<audio>`, `<video>`, `<source>`, `.size`, `.fcms-file`; Markdown rewrite note), `README.md` (one line on files if the feature list names images), `cli/src/commands/guide.ts` (news guide: `file` for PDFs, `<a data-field>`), `CHANGELOG.md` (`## Unreleased` → Added/Changed; Changed lists "image fields take images only" with the upgrade report and the fix), `spec/render/README.md` (new fixtures need nothing new — verify)
- Test: `cli/test/guide.test.ts`

- [ ] **Step 1: Failing test:** `guide.test.ts` `news guide mentions file fields for PDFs and <a data-field>`.
- [ ] **Step 2: Run** `npx vitest run cli/test/guide.test.ts` — Expected: FAIL.
- [ ] **Step 3: Write** the docs and the guide lines.
- [ ] **Step 4: Run** the gate `npm run build:worker && npm run typecheck && npm test && npm run build` — Expected: exit 0.
- [ ] **Step 5: Commit** `docs: files, replace and large uploads`

## Self-review notes

- Spec coverage: data (T1), field types + upgrade report (T2), URLs/caching/Range (T3), uploading incl. URL import and sessions (T4), replace/versions/restore/retention/roles/type guard/no webhook (T5), export/import/transfer (T6), rendering + Markdown rewrite + og:image + check (T7), CLI (T8), MCP (T9), usage warning (T5/T8), docs (T10). The real Cloudflare test in the spec's Testing section is a release step after the final review, not a task.
- Rulings made here (not in the spec): R2 key `media-v/<id>/<tag>` for versions ≥ 2; session owner = user id; restore shares the old key instead of copying; retention deletes an object only when no row uses its key; `imageFieldIssues` travels in `GET /api/usage`; media without `mimeType` render as images; Task 8 before Task 6.
