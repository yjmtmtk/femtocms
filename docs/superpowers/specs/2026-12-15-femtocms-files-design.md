# Files: `file` fields, replace with stable URLs, large uploads — design

Status: draft for the owner's approval. Target release: 0.14.0 (schema version 5 → 6).

## Why

A CMS has to hold more than pictures: the PDF menu, the recruiting guide, the price list, the IR report, a
sound file. femtocms stores any file today, but treats every file as an image:

- The only field type is `image`, and it takes any media id, so a PDF goes into an "image" field.
- The built-in markup renders every media value as `<img>`; a PDF becomes a broken image.
- A template cannot link to a file: `<img data-field>` is the only media binding, and `data-href="{pdf.url}"`
  URL-encodes the whole URL.
- A file cannot be replaced. Its URL `/media/<id>/<filename>` is served with `immutable` caching for a year,
  so new bytes would need a new id, and a QR code printed on a flyer or a link from another site keeps
  pointing at the old file.
- Uploads are read into Worker memory and capped at 20 MB, which rules out most video and large documents.

The owner wants this done properly, not as a patch: "CMS としては絶対必要になるはず。上手に設計したい。"
Everything here is behavior the AI cannot add from outside (server render output, URLs, caching, storage),
which is femtocms's rule for what to add.

## Decisions taken with the owner

1. **Two field types.** `image` stays and becomes images only; a new `file` type takes any file. (Rejected:
   one `file` type with `image` deprecated — alt text, dimensions, `<img>`, and `og:image` are image-only, and
   AI reads intent from the type name. microCMS and Sanity also keep image and file apart.)
2. **Scope B:** downloads plus replace with a URL that does not change. Playback features (podcast feeds,
   players) are out (scope C was not chosen).
3. **Large uploads, rebuilt (U1):** the Worker streams uploads into R2; large files go up in parts through the
   Worker (R2 multipart). No R2 API tokens, no presigned URLs, no person in the loop. (Rejected: U2 presigned
   direct-to-R2 — needs R2 S3 credentials made by a person in the dashboard; U3 streaming only — capped at
   the 100 MB request limit of the Free plan.)
4. **Replace with versioned URLs (R2):** pages get `…/<filename>?v=<n>` (immutable, cached for a year); the
   bare URL `…/<filename>` always serves the latest version with a short cache. Earlier versions are kept so a
   replace can be undone. (Rejected: R1 overwrite with revalidation everywhere — every image on every page
   would revalidate; R3 separate permalinks like `/files/menu.pdf` — another thing to manage; can come later.)

## Goals

- Field type `file` (with `multiple`, and optional `accept`), alongside `image` (images only).
- Uploads of any size the account allows, from the CLI, the HTTP API and URL import, without buffering whole
  files in Worker memory. Interrupted large uploads resume.
- Replace a media item's bytes (and filename) keeping its id; the stable URL serves the new version;
  undo by restoring an earlier version.
- Rendering: files render as links in the built-in markup and in templates; `<audio>`, `<video>`, `<source>`
  get `src`. Same output in embed.js, `deploy --site`, PHP hosting and `femtocms/render` (shared `core.js`).
- Range requests on `/media/*`, so large downloads resume and video/audio can seek.
- AI-facing docs (README, guide, reference, MCP tool descriptions) say when to use `image` vs `file`, how to
  replace, and which URL to print or share (`stableUrl`).

## Non-goals

- Podcast/RSS enclosures, players, thumbnails/posters, transcoding, image resizing.
- Private (members-only) files; every media URL stays public, as today.
- Named permalinks (`/files/menu.pdf`), folders, tags or search in the media library.
- Presigned direct uploads to R2.
- Large uploads over MCP: MCP keeps URL import and base64 (base64 stays capped at 20 MB). The tool descriptions
  point the AI to the CLI or URL import for big local files.

## Anti-goals (a failure even if it works)

- Pages get slower: images on pages must keep year-long immutable caching (versioned URLs).
- Existing URLs break: every `/media/<id>/<filename>` already in pages, Markdown or exports keeps working
  (it becomes the stable URL and serves the latest version).
- A person has to create tokens, enable settings or run anything beyond today's steps.
- The Worker holds a whole large file in memory (128 MB limit) or a single request exceeds the plan's body
  limit (100 MB on Free).
- Replace silently destroys the only copy of a file.

## Constraints

- Cloudflare: Free plan request body 100 MB; Worker memory 128 MB; R2 multipart parts at least 5 MiB except the
  last, all parts except the last the same size, at most 10,000 parts; R2 free storage 10 GB; incomplete R2
  multipart uploads are aborted by R2 after 7 days by default.
- Local dev (miniflare) must support the same paths (miniflare implements R2 multipart).
- Schema change goes through the existing migration/upgrade path (schema version 6); `upgrade` must work on
  the live site (femtocms.yjm.app) with existing media.
- Roles: uploading stays open to contributors and above (as today). Replacing or restoring a version changes
  what the public sees, so it needs editor or admin (same rule as changing alt text). Deleting stays admin.

## Design

### Data

- `media` keeps one row per item (id, alt, created_at, deleted_at, …) and gains `version` (current version
  number). The current version's filename, mime type, size and dimensions stay on the row so reads need no join.
- New table `media_versions`: (media_id, version, r2_key, filename, mime_type, size, width, height, created_at,
  created_by). Version 1 of every existing item is its existing R2 object; the migration writes rows pointing at
  the existing keys and copies nothing.
- New R2 keys for later versions are distinct per version (builder picks the layout); old keys are never reused.
- Retention: the newest 10 versions per item are kept (entry revisions keep 20); a replace that pushes one out
  deletes that version's R2 object. Emptying the trash deletes all versions of trashed items.
- New table `media_uploads` for multipart sessions (upload id, R2 upload id, target media id or "new",
  filename, mime, declared size, part size, uploaded parts with ETags, created_by, expires_at). Expired sessions
  are aborted and removed lazily when a new session starts (cron is opt-in, so no scheduled cleanup).

### Field types

- `image`: now validated on write — the media must be an image (`image/*`, excluding nothing new; SVG stays an
  image but keeps forced download as today). Reads unchanged: `{ id, url, width, height, alt, mimeType }`, plus
  the new `filename`, `size`, `stableUrl`, `version`.
- `file`: `{ "type": "file", "multiple"?: true, "accept"?: ["application/pdf", "image/*", ".zip"] }`. `accept`
  takes MIME types, `type/*` wildcards and extensions, checked on write. Read back as
  `{ id, url, stableUrl, filename, mimeType, size, version }` (+ width/height/alt when it is an image).
- `upgrade` to schema 6 lists image fields that currently hold non-image media (collection, entry, field) and
  says to change those fields to `file`; it changes no data and does not stop the upgrade. **(Decided after the
  builder check:)** the image-only rule is part of the normal reference check, so it applies to every write that
  re-checks references (create, update, publish, restore), not only to newly added ids: one rule, no
  "grandfathered" state. An entry still holding a non-image in an `image` field therefore cannot be saved or
  published until the field is changed to `file` (always valid, no data change); the error says exactly that.
  Such values already render as broken `<img>` today, so dropping them from `<img>` loses nothing. Changing a field's type from `image` to `file` is
  allowed (every image is a valid file); `file` → `image` is validated like any type change.
- Media usage (prune, usage counts) treats `file` exactly like `image`.

### URLs and caching

- `url` = `<origin>/media/<id>/<filename>?v=<version>`: served with `immutable, max-age=31536000`. A request for
  an older version that is still kept serves that version (immutable); one that is gone serves the latest with
  the short cache.
- `stableUrl` = `<origin>/media/<id>/<filename>` (no `v`): the latest version, `public, max-age=60`, with an
  ETag per version and 304 on `If-None-Match`. The filename segment is not used for lookup (as today), so links
  with an old filename keep working after a rename.
- Inline/attachment and `nosniff` rules stay as today (`INLINE_SAFE`). Range requests: `Accept-Ranges: bytes`,
  single ranges answered with 206 from R2 ranged reads; multi-range not supported (served as 200 full body).
- Renderers use `url` (versioned) so pages stay cache-friendly and change when a file is replaced.
- **Markdown (decided after the builder check):** the stored Markdown source keeps whatever URL was written; the
  AI is told to write `stableUrl` (bare). When Markdown is rendered to HTML (`html.<field>`, feed descriptions,
  `og:description`, the article body), every link or image pointing at this site's `/media/<id>/…` (absolute
  on the CMS origin, or root-relative) is rewritten to that item's current versioned `url`. The media ids are
  looked up in the same batch as field media. So a replace reaches Markdown bodies too, and their images keep
  year-long caching. Unknown or trashed ids are left as written. (Rejected: AI writes the versioned URL — the
  body stays pinned to an old version; AI writes the bare URL with no rewrite — every body image would be
  cached for only 60 seconds.)
- Hand-written site HTML (outside femtocms) that uses a bare URL gets the stable behavior: latest version,
  60-second cache with 304s. That is the price of a URL that never changes; the docs say to take `url` for
  images on hand-written pages when the file will not be replaced. Existing content on femtocms.yjm.app has
  no media (checked 2026-12-15).

### Uploading

- **Streaming single request** (new main path): `POST /api/media?filename=<name>` with the raw file as the body,
  `Content-Type` and `Content-Length` required; streamed to R2 (no buffering). Image dimensions come from the
  first bytes. Limit = the plan's body limit; a 413 from Cloudflare is turned into a clear error by the CLI.
- **Multipart sessions** for anything larger (and anything the CLI decides to split):
  - `POST /api/media/uploads` `{ filename, mimeType?, size, alt?, replace? }` → `{ uploadId, partSize, partCount }`.
    The server picks `partSize` (fixed, e.g. 32 MiB — builder tunes; must stay well under 100 MB and ≥ 5 MiB).
  - `PUT /api/media/uploads/<uploadId>/parts/<n>` raw body (exactly `partSize` except the last).
  - `GET /api/media/uploads/<uploadId>` → which parts are stored (to resume).
  - `POST /api/media/uploads/<uploadId>/complete` → the media record (new item, or new version when `replace`).
  - `DELETE /api/media/uploads/<uploadId>` aborts.
  - Only the key that started a session may use it.
- Existing inputs stay: multipart form (`file`) and JSON `{ base64, filename }` (both buffered, 20 MB cap),
  JSON `{ url }` (now streamed: known `Content-Length` up to R2's single-put limit streams straight in;
  unknown length is fed through a multipart session internally — builder's choice of mechanism).
- Import/transfer (`PUT /api/media/<id>` for `femtocms import` and local → production copy) gets the same
  streaming and multipart paths, so large files move too.

### Replacing and versions

- HTTP: `POST /api/media/<id>/replace` (same body forms as upload: raw stream, or start a session with
  `replace: "<id>"`), `GET /api/media/<id>/versions`, `POST /api/media/<id>/versions/<n>/restore` (makes a new
  version whose bytes are version n's; the history stays linear, so a restore can itself be undone).
- Type guard: an image can only be replaced by an image (fields typed `image` rely on it). Other files may change
  type; when the new type differs, the response carries a warning naming it. `accept` is checked when entries
  are written, not on replace (documented).
- Entries are not rewritten on replace: they store the id; the rendered `url` follows the new version. The webhook
  is not fired (no entry changed); the sitemap is unaffected.
- CLI: `media upload <file>` (chooses stream or parts, shows progress, resumes), `media replace <id> <file|--url>`,
  `media versions <id>`, `media restore <id> --version <n>`.
- MCP: `replace_media` (url or base64), `list_media_versions`, `restore_media_version`; `upload_media` and
  `replace_media` descriptions say large local files go through the CLI.

### Rendering (shared `core.js`)

- Media values now carry `mimeType`; "is image" = `image/*`. **(Decided after the builder check:)** the renderer
  does not learn field types. The built-in markup decides by MIME type (an image in a `file` field shows as
  `<img>`, a PDF as a link); templates decide by element (`<a data-field>` links any media, including an image
  meant for download). No API shape change is needed for this.
- Built-in markup: image → `<img class="fcms-image">` (unchanged); other files →
  `<a class="fcms-file" href="<url>">` with the filename and a size label (`<span class="fcms-file-size">1.2 MB</span>`).
  The article's default fields add non-image media fields after the Markdown fields.
- Templates:
  - `<img data-field>`: only images (non-image media removes the node, like a missing value).
  - `<a data-field="pdf">`: sets `href` to `url`; if the element has no text, the filename is put in.
  - `<audio|video|source data-field>`: sets `src` to `url`.
  - `data-field="pdf.filename"`, `pdf.mimeType` as text; `data-field="pdf.size"` on a media value prints the
    size label ("1.2 MB"); the raw byte count stays in the API.
- `og:image` uses the first `image` field, as today (now guaranteed to be an image).
- `check` knows `file` fields (templates binding a `file` field to `<img>` get a warning).

### Usage and limits

- `usage` counts the bytes of all kept versions and in-progress uploads, and warns at 80 % of the 10 GB free
  storage. The guide tells the AI to say so before uploading large video.

### Export / import

- Export writes the current version of each item (old versions are history, like entry revisions, which export
  also leaves out); import creates version 1. Large files stream both ways.

## Testing (for the plan)

- Shared render fixtures (`spec/render/*.json`) for file links, `<a>`/`<audio>`/`<video>` binding, size labels,
  image-only `<img>`, versioned URLs.
- Worker tests (workerd) for streaming upload, multipart session lifecycle (resume, abort, wrong owner,
  expired, wrong part size), replace/restore, retention, Range/304, migration of existing media, role checks.
- A real Cloudflare test: upload a > 100 MB file through the CLI, interrupt and resume, replace it, check the
  stable URL, versioned URL, Range seek in a browser `<video>`, then `upgrade` of a 0.13.0 site with media.

## Left to the builder

R2 key layout for versions; exact part size; how URL import with unknown length is chunked; table and column
names; how upload sessions record part ETags; the CLI's progress output; wording of docs and messages.
