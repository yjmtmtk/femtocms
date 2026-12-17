# femtocms reference

The full reference for femtocms. Start with the [README](../README.md): it covers running femtocms locally, adding news to a landing page and putting the site on the internet.

## Cloudflare login and the tools femtocms uses

- **Who does what.** Only the first Cloudflare sign-in (browser approval) and enabling R2 (payment method in the dashboard) need a person. deploy, upgrade and destroy may be run by an AI. What goes public is the owner's decision, so publishing an entry still waits for the person's approval of the preview. Publishing on the local site (`femtocms dev`) is fine while building, since nobody else sees it; the approval rule applies to the live site.
- **Local work needs no login.** You need a Cloudflare login only for `deploy`, `upgrade` and `destroy`. femtocms uses Cloudflare's `cf` CLI for this, and `cf` keeps its own login. In a terminal, those commands start `cf auth login` for you when you are signed out; without a terminal (an AI agent, CI) they stop and ask you to run `cf auth login` first, and a person approves the login in the browser.
- **Which tools:** femtocms uses an installed `cf` 1.x if there is one on your `PATH`, and `npx -y cf@1` otherwise. `cf` 1.x is used only for `deploy`, `upgrade` and `destroy`. The local site runs on miniflare `5.20261208.1`, fetched with `npx -y -p miniflare@5.20261208.1` on first use, about 217 MB installed, never into your project. `FEMTOCMS_CF` sets the cf command, and `FEMTOCMS_MINIFLARE=<path to an installed miniflare package>` runs the local site offline or with a copy installed elsewhere.
- **If npm refuses `npx cf@1` or miniflare:** a `min-release-age` setting in your `.npmrc` can make npm reject a version that was released only days ago (the error mentions `ETARGET` or `notarget`). Install `cf` yourself (`npm install -g cf@1`) or point `FEMTOCMS_CF` at it. For miniflare, install it once (`npm install -g miniflare@5.20261208.1`) and set `FEMTOCMS_MINIFLARE` to its package folder.
- **Custom domain:** femtocms has no option for it (neither has `cf`), and keeps it: `deploy`, `upgrade` and `webhook` leave it in place, and `destroy` removes it with the Worker (checked on real Cloudflare). The domain's zone must be in the same Cloudflare account. Add it in the dashboard (the Worker's Settings, Domains & Routes), or from a terminal with Wrangler (its own login: `npx wrangler login`) and a temporary config that holds only this, in an empty folder:

  ```json
  {
    "name": "<Worker name, e.g. femtocms or the deploy --name>",
    "account_id": "<account id>",
    "workers_dev": true,
    "routes": [{ "pattern": "<host, e.g. www.example.com>", "custom_domain": true }]
  }
  ```

  Save it as `wrangler.json` and run `npx wrangler triggers deploy` there. It changes only the Worker's triggers and creates the domain's DNS record. Keep `"workers_dev": true`: with routes and without it, Wrangler turns the workers.dev address off, and femtocms's commands use that address. With no `triggers` in the file, the minute Cron Trigger of a [rebuild webhook](#rebuild-webhook) is left as it is. Delete the folder afterwards. Then set each collection's `href` to the new host, so [canonical URLs](#article-pages) name it. The canonical follows the new host at once; a `deploy` is needed only when the `href` path changes (the route table is built at deploy).


## Without the embed: plain `fetch`

Published entries of a public collection are readable without a key, with CORS enabled. Copy and paste:

```html
<ul id="news"></ul>
<script>
  fetch("https://femtocms.<your-subdomain>.workers.dev/api/news?limit=5&sort=-publishedAt")
    .then((res) => res.json())
    .then(({ items }) => {
      const ul = document.getElementById("news");
      for (const item of items) {
        const li = document.createElement("li");
        li.textContent = `${new Date(item.publishedAt).toLocaleDateString()} ${item.data.title}`;
        ul.appendChild(li);
      }
    });
</script>
```

Use `textContent` (as above), not `innerHTML`, for plain-text fields.

**Markdown fields.** By default a Markdown field comes as its Markdown source in `data.<field>`. This is what you read, edit and save back. There is no `html`.

With `html=1`, a Markdown field comes only as HTML in `html.<field>`, and `data.<field>` is left out. Use it only to show content. Never save HTML into a Markdown field. The same holds for `GET /api/<collection>/<id-or-slug>`.

The HTML is safe to insert with `innerHTML`: raw HTML in the Markdown is escaped, and script URLs are dropped. Links to this site's media are absolute URLs of the current file versions. In the source, leave such links as they are.

The page embed (`embed.js`) and `femtocms/render` ask for HTML themselves. Templates need no change. A list embed also asks only for the fields its markup reads (see [What an embed asks for](#what-an-embed-asks-for)), so a title-and-date list renders no bodies.

The latest 20 news, with their bodies. One request is enough: 20 is within every plan's maximum.

```js
async function latest(base) {
  const page = await (await fetch(`${base}/api/news?html=1&sort=-publishedAt&limit=20`)).json();
  return page.items; // item.data.title is text (use textContent); item.html.body is HTML
}
```

**Reading a whole collection.** A page holds up to 100 entries on Workers Free and 1,000 on Workers Paid (`GET /api/me` shows which plan the site is on). `hasMore` says whether another page follows, and `nextOffset` where it starts (`total` counts every match, but only with `?total=1`, and costs a read of every match). To load all of a public collection, for example for a search index in the browser, follow `nextOffset` and ask only for the fields you need with `fields=` (the entry's `id`, `slug`, `status` and dates always come with it). Every order ends with the id, so pages do not overlap:

```js
async function loadAll(base, collection, fields) {
  const items = [];
  for (let offset = 0; ; ) {
    const page = await (await fetch(`${base}/api/${collection}?fields=${fields}&limit=1000&offset=${offset}`)).json();
    items.push(...page.items);
    if (!page.hasMore) return items;
    offset = page.nextOffset;
  }
}
// const products = await loadAll("https://cms.example.com", "products", "title,code");
```

Ask only the fields you need. The loop asks for 1,000 and follows `nextOffset`, so it works on both plans: a Free site answers pages of 100. Each page reads `offset + limit + 1` rows (D1 counts them). Very large entries (tens of KB each) make a page of 1,000 large: use a smaller `limit` or `fields` for them.

Each page is cached for 60 seconds like any public read. Do it once per visit (or keep the result in `localStorage`), not on every keystroke.

## Concepts

### Collections

A collection is a content type, for example `news`, `works`, `faq` or `site`.

| Property | Meaning |
|---|---|
| `name` | Identifier: lowercase letters, digits and hyphens, starting with a letter, up to 40 characters. Cannot be changed later. `collections`, `media`, `trash`, `keys`, `users`, `me`, `export`, `import`, `reset`, `usage`, `webhook` and `render` are reserved. |
| `label` | Display name. |
| `description` | What the collection is for. Written for AI: assistants read it before writing content. |
| `kind` | `list` (many entries, the default) or `single` (exactly one entry, for site settings or LP copy). |
| `public` | Whether published entries can be read without a key (default `true`). |
| `fields` | The field definitions. |
| `href` | Optional. Where an entry's page lives on your site, as an absolute `http(s)` URL template such as `https://example.com/news/{slug}` or `https://example.com/news.html?slug={slug}`: the same placeholders as the embed's `data-href` (`{slug}` falls back to the id, `{id}`, `{publishedAt}`, any top-level field name; values are URL-encoded). At most 500 characters. Used for the links in the collection's [feed](#feeds). `null` in an update clears it. |

### Fields

Every field has `name` (a letter, then letters, digits or underscores; `id`, `slug` and `status` are reserved), `type`, and optionally `label`, `description` (for AI), `required`, `default` and `unique`.

| Type | Holds | Options |
|---|---|---|
| `text` | One line of text | `maxLength`, `pattern` |
| `textarea` | Plain multi-line text | `maxLength`, `pattern` |
| `markdown` | Markdown body. Read back as source and as HTML (see [Markdown](#markdown)) | `maxLength`, `pattern` |
| `number` | A number | `min`, `max`, `integer` |
| `boolean` | true / false | none |
| `datetime` | ISO 8601 date-time | none |
| `select` | One or several choices | `options`, `multiple` |
| `image` | A reference to an uploaded image (media whose type is `image/*`; a PDF or other file fails the write). Read back as the media object `{ id, url, stableUrl, version, filename, mimeType, size, width, height, alt, createdAt }` | `multiple` |
| `file` | A reference to any uploaded media file (PDF, ZIP, audio, video; an image too). Read back as the same media object | `multiple`, `accept` |
| `reference` | A reference to an entry of another collection (read back as its id, or the entry itself with `expand`; `null` when the entry is missing or in the trash) | `collection`, `multiple` |
| `list` | A repeated group of small items (FAQ Q&A, price rows). One level of nesting | `fields` |
| `json` | Free-form JSON (escape hatch) | none |

`pattern` is a regular expression the whole value must match, checked on every write (MCP, HTTP, CLI, import): `[a-z0-9-]+` accepts `spring-sale` but not `Spring Sale`. The anchors are added for you and the `u` flag is on; there are no other flags. An empty value is not checked (use `required` to forbid it). A pattern is at most 200 characters. Pair it with `maxLength` and avoid nested repeats such as `(a+)+`, which can make matching slow. Rules that need judgment (tone, how long in sentences, what to avoid) belong in the field's `description` instead: the AI reads it before writing.

`accept` (on `file` fields) limits the media types a field takes: a list whose entries are `type/subtype` (`application/pdf`), `type/*` (`image/*`) or a file extension (`.zip`), compared case-insensitively against the media's type or the end of its file name. Without it, any file is accepted. It is checked when an entry is written (create, update, publish, restore of a revision), not when a file is replaced, so replacing a PDF with another type is allowed (the response carries a `warning`).

`unique: true` (on `text` and `number` fields at the top level, not inside a `list`) means no two entries of the collection may hold the same value, for example a product code. It is checked on every write (create, update, publish, restore of a revision, import). Entries in the trash count, as with slugs, so restoring one cannot make a duplicate. An empty value is not checked, and the comparison is exact (text is case-sensitive). A duplicate fails with `validation_failed`, the message `already used by another entry` and a hint that names the entry holding the value; if two writes race for the same value, the second gets `conflict`. Every unique field has an expression index (named `entries_unique_…` after the field, on the collection and the value of that field), so the check reads a few rows instead of scanning the collection, and writes to a large catalog stay fast. `dev`, `deploy` and `upgrade` create the index for fields that already exist, and creating or updating a collection keeps the indexes in step (an index no collection needs any more is dropped). Creating one on a collection that already holds thousands of entries takes a moment, once. Turning `unique` on does not check the entries you already have: if two of them share a value, `export` (and so `deploy`'s first transfer) keeps it on the older entry and leaves it out of the newer one, listing it with the other dropped values, so the export still imports.

A definition file for `femtocms collections create --file news.json` (YAML works the same way). `kind` and `public` can be left out:

```json
{
  "name": "news",
  "label": "News",
  "description": "Announcements on the landing page: a short title, an optional photo and a markdown body.",
  "fields": [
    { "name": "title", "type": "text", "required": true, "maxLength": 80 },
    { "name": "category", "type": "select", "options": ["info", "event", "closed"] },
    { "name": "color", "type": "text", "maxLength": 7, "pattern": "#[0-9a-f]{6}", "description": "Accent colour as #rrggbb" },
    { "name": "photo", "type": "image" },
    { "name": "body", "type": "markdown" }
  ]
}
```

Changing the schema: adding a field leaves existing entries without a value (or with the `default`); changing a type is a remove plus an add, with no automatic conversion. Adding or changing a `pattern` (or `maxLength`, `min`, `max`, `unique`) does not re-check existing entries; an entry is checked the next time it is written (also when only another field changes, and when it is published). `export`, and so `deploy`'s first transfer, leaves out any stored value that does not pass the current definition and warns about it (`export` names the first 10 and lists all of them in data.json; `deploy` names all of them), so fix or clear such values before exporting.

**Renaming a field.** In a `collections update` (`PATCH /api/collections/<name>`, MCP `update_collection`), give the field its new name and `renamedFrom: "<old name>"`. Every stored value moves to the new name, in all entries of the collection (the trash included) and in their revisions, in the same database batch as the new definition, so nobody sees a half-moved collection:

```json
{ "fields": [ { "name": "title", "renamedFrom": "name", "type": "text", "required": true }, { "name": "body", "type": "markdown" } ] }
```

- Values keep their type: a string stays a string, a number a number, a list or object stays structured. The answer lists `renamed` (`{ from, to, entries }`, `entries` being how many entries held a value).
- `renamedFrom` is not stored. Once the old name is gone and the new one exists it is ignored, so running the same definition file twice is safe. A definition file that keeps `renamedFrom` stays safe to run again, but if a later edit adds a new field with the old name, remove the stale `renamedFrom` first (otherwise the update is refused). If an entry (the trash included; a stored `null` does not count) still holds a value under the new name, left by a field removed earlier, the update is refused with `conflict`, naming the field and how many entries hold one, and nothing moves: name the new name in `allowRemove` to replace those values with what the old name held (no value at all when it held none), or move them elsewhere first. Such values in revisions only do not block; the rename replaces them, so restoring an old revision does not bring back a stale value.
- It is `validation_failed`, and nothing moves, when the old name is not a field (and the new name is not either), when the new name already is a field, when two fields are renamed from one name, or when the old name is still in the new list. To swap or chain names, update in separate steps through a name nobody uses. `renamedFrom` works on top-level fields only, not inside a `list`: rewrite those entries instead.
- A rename writes every entry and revision row of the collection that holds the field, and Workers Free allows 100,000 D1 rows written a day. If D1 cannot finish the batch (`payload_too_large`) nothing changes and the hint describes a step-by-step rename.
- A page that names the old field (`data-field`, `data-sort`, `data-filter`, `data-href` or the collection's `href` placeholders) is not changed. Update the pages, then run `femtocms check`. An `href` that uses the old name comes back as a warning.

**Removing a field.** A field that holds a value in any entry of the collection (the trash included; a stored `null` does not count) is not removed silently: the update is refused with `conflict`, naming each field and how many entries hold a value, and says how to go on. If it was a rename, use `renamedFrom`. To remove it, send `allowRemove: ["<field>", ...]` in the same update (CLI `collections update <name> --file <f> --allow-remove <field>`, repeatable; MCP `update_collection` has `allowRemove`). A field inside a list is written `list.sub` and is checked when the list stays a list; a list that changes type is not treated as removing its sub-fields. The values stay stored: they come back when a field of the same name is added again, and meanwhile they are not returned.

**A `title` field.** The page title (`data-document-title`), `og:title` and the built-in markup's heading read the top-level field named `title`. A collection (list or single) without one gets a warning on `collections create` and on each `collections update` that changes its fields, saying to rename the headline field with `renamedFrom`. `femtocms check` also warns about a `data-document-title` on an entry embed of such a collection. Feeds keep their fallback (the first text field).

**Warnings.** A response may carry `warnings`, an array of strings, next to the object it returns (a collection or an entry), only when there is something to say; the object itself is unchanged. The CLI prints each as `Warning: <text>` on stderr (not with `--json`, which has them in the output); MCP and HTTP return them. Read them: the write has succeeded.

### Markdown

`markdown` fields are rendered to HTML by the CMS (`html.<field>` with `html=1`, the article body, feeds), the same way everywhere. Reads without `html=1` give only the Markdown source (see [Markdown fields](#without-the-embed-plain-fetch)).

- **Supported:** CommonMark, plus GFM tables and strikethrough with `~~` (`~~old price~~`).
- **Emphasis next to Chinese, Japanese and Korean.** `**…**`, `*…*` and `~~…~~` work right next to CJK text and punctuation with no space (`会場は**「まあぶオートキャンプ場」**です` is bold), following the [markdown-cjk-friendly](https://github.com/tats-u/markdown-cjk-friendly) specification; `__…__` and `_…_` do not work right next to CJK letters (`__「重要」__です` stays text), so use `**` in CJK text.
- **Not supported:** bare URLs, `www.` addresses and e-mail addresses are not turned into links; task lists are text (`- [x] done` is a list item reading `[x] done`); a single `~` does not strike through (`10~20` keeps its tilde); footnotes (with a `[^1]: note` line, `[^1]` becomes a link reading `^1` to a page that does not exist and the note is not shown; write notes as plain text, such as `※1`).
- **Line breaks.** A single newline is a line break (`<br>`) in paragraphs, list items and quotes, a blank line starts a new paragraph, and code blocks keep their lines as written. So text wrapped at a fixed width breaks at every wrap: join those lines.
- **Links.** Write links as `[text](url)` or `<url>` (`<https://example.com>`, `<info@example.com>`).
- **Safety.** Raw HTML is shown as text, not as markup. A link or image whose URL has a scheme other than `http`, `https`, `mailto` or `tel` is dropped and its text kept (entities such as `&colon;` are decoded before this check). Image alt text is plain text.
- **Rules that surprise writers.** A line like `[注1]: 補足` is a link definition and does not appear on the page (write `\[注1]: 補足` to keep it). A line of `---` (or `===`) right under a line of text makes that text a heading; for a rule, leave a blank line before `---`. A line that starts with four spaces is a code block after a blank line; right after a line of a paragraph it continues the paragraph.

### Media and files

Upload a file once, then put its id in an `image` or `file` field. The media object is `{ id, url, stableUrl, version, filename, mimeType, size, width, height, alt, createdAt }` (`width` and `height` only for images that femtocms can measure).

- **Two addresses.** `url` is `<site>/media/<id>/<filename>?v=<version>`: the bytes of that version never change, so it is served `public, max-age=31536000, immutable`. Use it on pages. `stableUrl` is the same path without `?v=` and always serves the newest version, `public, max-age=60`: use it for print, QR codes and links that must never change, and write it in Markdown (see below). Both carry an `ETag` (`"<id>-v<version>"`) and answer `If-None-Match` with `304`. The file name in the path is not used to find the file, so an old link keeps working after a rename. A `?v=` for a version that is gone serves the newest one, with the short cache. Hand-written page HTML that uses a bare `stableUrl` gets the 60-second cache: for an image that will not be replaced, take `url`.
- **Range requests.** Media answers `Accept-Ranges: bytes`: one range gets `206` with `Content-Range`, an unsatisfiable range `416` with `Content-Range: bytes */<size>`, several ranges the whole file (`200`), `If-Range` with the current `ETag` honours the range and otherwise sends the whole file. `HEAD` works. Images, PDF, audio, video and plain text are shown inline; every other type, and SVG, is sent as a download (`nosniff` always).
- **Replace.** `media replace <id> <file>` (HTTP `POST /api/media/<id>/replace`, MCP `replace_media`) puts a new file under the same id: entries keep pointing at it, and the `url` they read back carries the next version number, so pages pick it up without being edited. Nothing is rewritten and no webhook is sent. An image can be replaced only by an image (image fields rely on that); other files may change type, and the response then carries a `warning` naming the new type. The `alt` text stays as it is: an `alt` sent with a replace is ignored (use `media update`). Replace needs an editor, manager or admin key, as does restoring a version.
- **Versions.** Each replace is a version; the newest 10 are kept (older ones are deleted, and so are their files in R2). `media versions <id>` (HTTP `GET /api/media/<id>/versions`, MCP `list_media_versions`) lists them newest first with the `url` of each. `media restore <id> --version <n>` (HTTP `POST /api/media/<id>/versions/<n>/restore`, MCP `restore_media_version`) makes version `n` current again as a new version, so a restore can itself be undone. A version that is no longer kept is `not_found`. `export` and `deploy` move the current version only.
- **Markdown.** Write `stableUrl` (or `/media/<id>`) in Markdown. When the CMS renders it (`html.<field>`, the article body, feeds), every link or image that points at a media item of this site, absolute on the site's origin or root-relative, is rewritten to that item's current `url`, whatever file name or `?v=` was written, so a replaced file reaches Markdown bodies and keeps the year-long cache. Links to other sites, to ids that do not exist or are in the trash, and the stored Markdown source are left as written. For example, with media `m_8fk2a1b3c4d5` (`menu.pdf`), this Markdown in a `markdown` field:

  ```markdown
  [Download the menu](/media/m_8fk2a1b3c4d5)
  ![Spring menu](/media/m_8fk2a1b3c4d5/menu.pdf)
  ```

  is read back with `html=1` in `html.<field>` with both addresses replaced by the item's current `url` (`/media/m_8fk2a1b3c4d5/menu.pdf?v=3`), and keeps following the file when it is replaced.
- **Same bytes, same file.** Uploading bytes that a live media item already holds as its current version returns that item with status `200` and `existing: true`, instead of a copy (`201`). It keeps its own `alt` and file name: an `alt` sent with the upload is not applied. The match is the MD5 that R2 computes while storing the file, plus the size, so the Worker spends no CPU on it and a client cannot forge it. `?new=1` (the literal `1`; CLI `--new`, MCP `upload_media` with `new: true`) always makes a new item, for example to give a second copy its own `alt`. `GET /api/media?md5=<32 hex>&size=<bytes>` lists the live items with those bytes, oldest first (the first is the one a duplicate upload returns), and echoes `md5` and `size` in the answer. Not deduplicated: a replace, upload sessions (a file sent in parts), `PUT /api/media/<id>`, items in the trash, old versions, and files uploaded before 0.15.0 (no stored MD5). The CLI computes the MD5 itself and asks first, so a file the site already has is not sent: `media upload` prints `Already uploaded: <id> (same file)  <url>`. It does not ask for `--new`, `--resume`, `--url`, a replace, an import, or a file above the 64 MiB stream limit. So running an upload again after a failure is safe. An existing item returned this way keeps its own upload time, so `media prune` may list it right away if no entry uses it yet: save the entry before pruning.
- **Deleting media.** `media delete <id...>` (HTTP `POST /api/media/delete` `{ ids, force? }` giving `{ trashed }`, or `DELETE /api/media/<id>[?force=1]`; MCP `delete_media` with `ids` or `id`, and `force`; admin only) moves 1 to 100 items to the [trash](#trash), all or nothing; to clear unused files in bulk, use `media prune` (see **Unused media** below). It refuses (`conflict`) media that a live entry of a live collection uses (in a field, a list item or a Markdown link), listing up to 5 uses per media as `collection/slug-or-id`, so no page loses its file by accident; unknown or already trashed ids, and ids that are not media ids, are `not_found`. Revisions and trashed entries do not count here (they do for `prune`), because the question is whether a page breaks. `--force` (`force: true`) moves them anyway; `trash restore` brings them back. MCP `delete_media` with `id` answers `{ trashed: [id] }`.

#### Uploading

- **Raw body (any size the zone plan's request limit allows).** `POST /api/media?filename=<name>[&alt=<text>]` with the file as the body. `Content-Length` is required; `Content-Type` is optional (without it, or when it is generic such as `application/octet-stream`, the type comes from the extension of `filename`). The body is streamed into R2 without being held in memory, and femtocms sets no size limit of its own: Cloudflare's request body limit is the cap. It belongs to the plan of the zone the site is served from, not to the Workers plan: 100 MB on Free and Pro, more on Business and Enterprise. The CLI stays below it by itself. `?filename=` wins over the Content-Type: a `.json` or `.html` file is uploaded as itself.
- **Upload sessions, for larger files.** `POST /api/media/uploads` `{ filename, size, mimeType?, alt?, replace? }` gives `{ uploadId, partSize, partCount }` (parts are 32 MiB, at most 10,000); `PUT /api/media/uploads/<uploadId>/parts/<n>` sends part `n` as a raw body (exactly `partSize` bytes, the last part the rest; parts may go in any order or in parallel); `GET /api/media/uploads/<uploadId>` lists the parts stored (to resume); `POST /api/media/uploads/<uploadId>/complete` gives the media object; `DELETE` aborts. A session expires after 24 hours, only the user who started it can use it, and its unfinished bytes count in `usage`.
- **CLI.** `media upload <file>` streams a file up to 64 MiB in one request and uses a session above that, with progress on a terminal; it prints how to continue the upload (`--resume <uploadId>`, same file) when the session starts and again if the upload fails, so a killed process (Ctrl-C, a command timeout) can still be resumed.
- **From a URL.** `media upload --url <url>` (JSON `{ url }`) makes the server fetch the file and stream it into R2, also without a size limit of femtocms's own. A `*.workers.dev` URL cannot be fetched (Cloudflare answers 404 to a Worker that fetches workers.dev). When the other server sends no `Content-Length`, the Worker reads the body chunk by chunk, and a large file can exceed the CPU limit of a request (10 ms on Workers Free, 30 s by default on Workers Paid): download it and use `media upload <file>` instead.
- **Base64 and form (buffered).** JSON `{ base64, filename }` and a multipart form `file` are held in memory, so the 20 MB limit applies to them only (MCP `upload_media` and `replace_media` with `base64`).
- **Uploading again.** A new file with the same bytes as an existing item is not stored twice: see "Same bytes, same file" above.
- **Roles.** Contributors and above upload; replace and restore are editor, manager or admin; delete and prune are admin; emptying the trash is manager or admin.

R2's free storage is 10 GB. `usage` counts every kept version and every unfinished upload (until its session expires after 24 hours; reading usage cleans up expired ones, and a reset aborts them all) and sets `storageWarning` at 8,000,000,000 bytes (80 %); the CLI then says so, so check with the owner before uploading large video. Old versions go on their own (10 are kept), and `media prune` lists files that nothing uses.

### Entries, drafts and publishing

An entry has an `id` (`e_...`), an optional `slug`, a `status` (`draft` or `published`), `data` (the field values), and `createdAt`, `updatedAt`, `publishedAt`, `unpublishAt`. Fetch by id or by slug.

- A new entry is a draft unless you give `status: "published"`. Publishing checks the required fields. Types, lengths and ranges are validated on every write, so an AI can fill a draft in step by step.
- **`required` is enforced when you publish**, not when you save a draft. The error lists the missing fields.
- A field you send replaces that field whole: a whole text, a whole list, a whole JSON value. Send only the fields you change. Never send back values you got through `expand`, or HTML you got with `html=1`.
- `null` clears a field. A required field cannot be cleared on a published entry (or one the same write publishes). A unique field can be cleared.
- Contributors save drafts. Editors, managers and admins also publish and edit published entries.
- **References the public cannot see.** When a write leaves an entry published (`create` with publish, `publish`, an update of a published entry, `PUT` on a single collection, restoring a revision of a published entry), every reference in its resulting data is checked, not only the ones just changed. A reference to an entry that is a draft, scheduled for later, unpublished by `unpublishAt`, or in a collection that is not public gets a `warnings` entry naming the field path and the id, because public pages show nothing for it. The write still succeeds. Publish the target too, or change the reference.
- **Scheduling:** publish with a future `publishedAt` (CLI `entries publish --at`, MCP `publish_entry`'s `publishedAt`, or the publish request body). Include a time zone offset (e.g. `2026-12-12T09:00:00+09:00`); without one the time is UTC. The entry stays hidden from the public and read keys until then and appears by itself (up to a minute later, because of the public cache). Staff keys see it; `filter[publishedAt][gt]=<now>` lists what is scheduled.
- **Expiring:** `unpublishAt` takes a published entry down at a set time (a campaign, a "closed today" notice). Set it when you publish (CLI `entries publish --until`, MCP `publish_entry`'s `unpublishAt`, or the publish request body) or with an update (`null` clears it; CLI `--unpublish-at`, where `none` clears it). From then on the public and read keys no longer see the entry, in lists, single reads, references, the feed and the embed (up to a minute later, because of the public cache). Nothing runs at that time: the status stays `published` and staff keys still see it; `filter[unpublishAt][lte]=<now>` lists what has expired. It must be later than `publishedAt`, and publishing with an `unpublishAt` that has already passed is refused. Unpublishing keeps it.
- Failed writes return a structured error, `{ "error": { "code", "message", "issues": [{ "path", "message", "expected", "received" }], "hint" } }`, so the caller can fix the input itself. Messages are in English; branch on `code`, whose values are fixed, rather than on the message text.
- Drafts are visible only to contributor, editor, manager and admin keys, or with a time-limited preview token (see `preview`).
- **Changing a slug is safe:** the old slug keeps leading to the entry (see [Former slugs](#former-slugs)).

#### Saving many entries at once

`POST /api/<collection>/batch` (MCP `save_entries`, CLI `entries batch <collection> --file <items.json>`) creates and updates many entries of a list collection in one request:

```http
POST /api/products/batch
Content-Type: application/json

{ "items": [
  { "id": "e_0001abcd0001", "data": { "price": 1030 } },
  { "slug": "p-2001", "create": true, "data": { "title": "New product", "code": "P-2001", "price": 500 }, "status": "published" },
  { "slug": "p-0007", "data": { "price": 2060 }, "status": "published", "publishedAt": "2027-01-01T09:00:00+09:00" }
] }
```

- `POST /api/<collection>/batch` takes `{ items }`: up to 25 items on Workers Free, 1,000 on Workers Paid (`GET /api/me` shows the site's `limits.batch`; local `dev` takes 1,000), and at most 10 MB. More is refused: send them in batches of the site's size (the CLI does this). Each request is all or nothing. A series of requests is not.
- Each item names its entry by `id`, or by `slug`. A slug no entry holds is an error, unless the item has `"create": true`. With it, the item creates a new entry with that slug, or updates the entry that holds it. `result` (`created`, `updated` or `unchanged`) says which. To change an entry you know, use its `id`.
- An item takes `id` or `slug`, `create`, `data`, `status` (`"draft"` or `"published"`), `publishedAt` and `unpublishAt`; any other property is refused. `data` is merged into the stored data as `PATCH` merges it. With `id`, a `slug` renames the entry. `status: "published"` on a draft publishes it (as `publish`: required fields, the publish time, scheduling); `"draft"` on a published entry unpublishes it. An item that changes data and status together is one save with one revision. The permissions are those of the single write each item stands for, and the same entry named twice is refused. `single` collections are refused: use `PUT /api/<name>`.
- The answer is `{ items: [{ id, slug, result, status }], warnings }`, in request order. An item that changes nothing is not written and comes back `unchanged`.
- If any item fails, nothing is saved: the answer (`422 validation_failed`) lists each failing item in `error.items` and each problem in `error.issues` (`items[3].data.price`). Fix those items and send the whole batch again. Do not change values a person gave you to make a batch pass: tell them which item and field failed.
- `warnings` is an array of texts, each starting with `items[<i>] (<slug or id>):`. A warning does not stop the save.
- A slug or unique value that another entry holds now is refused, even if the same batch moves it away from that entry: to swap two values, use two batches through a temporary value. If another write changes one of the entries while the batch is being saved, nothing is saved and the answer is `409 conflict`: read the entries again and send the batch again.
- A request that timed out, or failed with `503` and `retrySafe: false`, may have been saved. Compute new values once, before you write, and keep them. Then send the same batch again, which is safe: items already saved come back `unchanged`. Never send values computed from a new read after a partial run (a price raised by 3 % would be raised twice).
- **When your writes change what a list matches, read first, then write.** Publishing drafts changes what `status=draft` matches, and changing prices changes a `sort=price` order. Paging with `offset` while you write skips entries. Collect all the ids first, then write.
- An item cannot reference an entry the same batch creates: create it in an earlier batch.
- Each saved entry writes about 8 rows (Workers Free allows 100,000 a day). Unchanged items write nothing.
- **CLI.** `entries batch <collection> --file <items.json>` (`-` reads stdin) takes a JSON array of items, the shape of `items` above. It is sent in batches of the site's size (25 on Workers Free, 1,000 on Workers Paid, read from `GET /api/me`, and smaller when a batch would pass 10 MB); each batch is all or nothing; the file as a whole is not. It stops at the first batch that fails, prints the failing items numbered by their place in the file, and says which items were saved; run the same command again after fixing the file. A `503` is resent up to 3 times. For example, prices up 3 %: `femtocms entries list products --json --fields price --limit 1000` (follow `nextOffset`), then build `[{ "id": …, "data": { "price": … } }, …]` once and save it with `entries batch products --file items.json`.

### Former slugs

When an entry's slug changes, the old one is kept as a **former slug** of that entry, so links that used it keep working.

- **Reading:** `GET /api/<collection>/<slug>` (and MCP `get_entry`) with a slug no entry holds now returns the entry that last left it, with its current `slug`. A client can tell from the answer: the key it asked with is neither the entry's `id` nor its `slug`.
- **Rendered pages redirect:** pages femtocms renders (`deploy --site`, PHP hosting, `femtocms/render`) answer an article URL with a former slug with a `301` to the entry's current URL (path-style or `?slug=`) on the host that was asked (a local `dev --site` or the workers.dev address is never sent to the custom domain; the canonical tag names it), keeping the visitor's other query parameters (on PHP hosting they are dropped: femtocms.php sends the Worker only the path and `?slug=`). One hop, however many times the slug changed. A `?preview=` URL renders instead. embed.js on a `?slug=` page shows the entry and replaces `slug` in the address bar with the current one.
- **The holder wins:** a former slug reserves nothing. Any entry may take it as its own slug; from then on it is that entry's. If that entry later leaves it or is deleted for good, the old URL leads to the entry that left it last, or nowhere.
- **Visibility is unchanged:** a draft, a scheduled or expired entry, or one in the trash is `not_found` by a former slug for anyone who cannot see it by its current slug; there is no redirect that would reveal a new slug.
- **Writes are not resolved:** update, publish, unpublish and delete by a former slug are `not_found`; use the id or the current slug.
- **Preview links** (`preview`, staff only) may name an entry by a former slug too; the token always carries the entry's id.
- **Kept until** the entry is deleted for good (emptying the trash); moving it to the trash keeps them. `export` writes them as `formerSlugs` (newest first) and `import` brings them back, so a rebuild or `deploy`'s first transfer keeps old URLs working.

### Trash

Every delete (entries, media, collections) **moves the item to the trash**. Deleting a collection moves its entries with it. Trashed items disappear from the API, the embed and previews: an image or reference field whose target is missing or in the trash reads as `null` (a `multiple` field leaves it out of the array), and a trashed media file's URL returns 404.

- Restore with `trash restore <id>`; the item comes back as it was (draft or published).
- `trash empty` removes everything in the trash for good (D1 rows and R2 files). It is for a manager or admin and asks for no confirmation: the trash is the undo of every delete before it, and emptying it is the deliberate second step, as in WordPress. Items stay in the trash until someone empties it. There is no way to delete a single item for good.
- While an entry is in the trash its slug stays reserved, so it can be restored.

**Unused media.** `media prune` (and the MCP tool `prune_media`) finds media that no entry uses. Media is *in use* when an entry's stored data, or one of its kept [revisions](#revisions), mentions its id anywhere: an image or file field, an image or file in a list, or a Markdown link or image. So restoring a revision never meets an image that prune took away; revisions are bounded per entry, so this keeps a bounded amount of media. The website's own HTML is not looked at, so an image that only a hand-written page uses counts as unused. Media less than 1 hour old is never listed, so an upload made just before its entry is saved is safe. Entries in the trash (or in a trashed collection) still count as users, with their revisions, so restoring them does not break an image; pass `--ignore-trashed` (`ignoreTrashed`) to prune those too. Without `--apply` it only lists; with `--apply` it checks again at that moment and moves what is unused then to the trash, which can differ from the earlier list (a file that an entry started using in between is skipped; one that became unused or turned 1 hour old is included), and lists what actually moved. `trash restore` brings one back, and `trash empty` frees the R2 space but permanently deletes everything in the trash, not only these files. `usage` shows how much the database and the media take up.

### Revisions

When a save changes an entry's content, the version it replaces is kept as a **revision**. Revisions are kept on update, publish, unpublish, a `PUT` on a `single` collection, and a restore. A save that changes nothing keeps nothing. A revision holds the entry's data, slug, status, publication date and `unpublishAt`, who saved that version (`authoredBy`), who replaced it (`replacedBy`; both are user names) and when (`replacedAt`).

- **Retention:** per entry, the newest 20 revisions are kept, plus the newest one from each author. So after an overwrite spree the original author's version is still there. Emptying the trash deletes the revisions of the entries it removes.
- **Who can see them:** contributor, editor, manager and admin keys can list and read the revisions of any entry, including one in the trash (not while its collection is in the trash).
- **Who can restore:** a restore needs the same right as editing the entry in its current state (see [Users and roles](#users-and-roles)): an editor, manager or admin for any entry, a contributor only for their own draft. An entry in the trash must be restored from the trash first.
- **Restore** brings back the revision's data, slug, publication date and `unpublishAt` (the dates only when the revision has a publication date). It never changes the status: a published entry stays published, a draft stays a draft. But it brings back that version's publication date, so a future one hides a published entry again until then. The version it replaces is kept as a revision, so a restore can be undone.
- **Not exported:** `export` does not include revisions, so a rebuild starts every entry's history afresh.
- **Size:** about 25 revisions per entry. 200 entries of 5 KB come to about 25 MB, well within D1's database size limit (500 MB on Workers Free, 10 GB on Workers Paid).

### Users and roles

A **user** is a person, or a service such as a website's server. It has a unique name (case-insensitive, 1 to 100 characters) and one of five fixed roles, highest first: `admin`, `manager`, `editor`, `contributor`, `reader`. A **key** is only a credential and belongs to one user. A role change applies to all of the user's keys at once, and there are no per-key permissions.

| | reader | contributor | editor | manager | admin |
|---|---|---|---|---|---|
| Read published entries, public and private collections | yes | yes | yes | yes | yes |
| Read drafts, review requests, media list, trash, revisions, usage; create preview URLs | | yes | yes | yes | yes |
| Use `/mcp` | | yes | yes | yes | yes |
| Create a draft | | yes | yes | yes | yes |
| Create an entry as published | | | yes | yes | yes |
| Edit, trash or restore a draft; request or withdraw review | | own only | any | any | any |
| Edit a published entry; publish or unpublish; trash or restore a published entry | | | yes | yes | yes |
| Restore a revision | | same rule as editing the entry in its current state | yes | yes | yes |
| Upload media (with its alt text) | | yes | yes | yes | yes |
| Change the alt text of existing media | | | yes | yes | yes |
| Empty the trash | | | | yes | yes |
| List users | | | | yes | yes |
| Add a user; change a user's role; remove a user; create, list and revoke keys; invite | | | | managers, editors and contributors, and only to those roles | yes (over MCP, as a manager: see [MCP tools](#mcp-tools)) |
| Delete or prune media; restore media or collections from the trash | | | | | yes |
| Collections, export, import, the rebuild webhook | | | | | yes |

- **Own** means the draft was created by the same user, whichever of their keys was used. A draft with no creator belongs to nobody, so only an editor, manager or admin can edit it.
- A `PUT` on a `single` collection follows the create rule when the entry does not exist yet, and the edit rule when it does.
- **reader** is for a website's server that reads non-public collections. A reader never sees drafts and gets 403 on `/mcp`.
- **manager** is an editor who also looks after people: the person in charge on the client's side of a site that someone else built (see [From build to handover](#from-build-to-handover)).
- Differences from WordPress: a contributor can upload media; there is no Author role (use contributor when posts should be reviewed, editor when you trust the person to publish); only a manager or admin deletes for good (by emptying the trash), and the trash never empties itself.
- **A reader or contributor can never change what the public site shows**, by any path (publish, edit a published entry, trash or restore one, restore a revision onto one, `PUT` an existing single entry, change media alt text, delete media).
- A refused write returns `forbidden` with a hint. For publishing the hint is: `A contributor cannot publish. Call request_review and ask an editor, manager or admin to publish it.` People and emptying the trash, refused to an editor or contributor, answer `Ask a manager or admin to do this.`; what only an admin does answers `Ask an admin to do this.`

**What a manager may do with people.** A manager acting on a user checks two roles: the user's current role and the role asked for. Both must be `manager`, `editor` or `contributor`. So a manager:

- cannot change, remove, invite or make keys for an admin or the owner (`forbidden`: `Only an admin can change an admin. Ask the site's administrator.`), and cannot give the `admin` or `reader` role (`forbidden`: `A manager can give the roles manager, editor and contributor. Ask the site's administrator for anything else.`);
- cannot reach a reader either: a reader is a service account (a website's server, the `femtocms php` render user) that the site's administrator sets up, and removing it would quietly break the website (`forbidden`: `A reader is a service account (such as a website's server) that the site's administrator sets up. Ask the site's administrator.`);
- may make other managers, and may act on themselves: rotate their own key, step down to editor, or remove themselves. There is no "last manager" guard: an admin can always put things right;
- cannot restore a removed admin or reader (`users add` or `invite_user` with their name is `forbidden`, and the user stays removed);
- sees, with `keys list`, only the keys of users they may manage (OAuth children included); `keys list <user>` for anyone else is `forbidden`;
- sees everyone with `users list`, admins and readers included, so the client can see who has access to its site; the CLI shows `-` in the key column for users the caller cannot manage.

These checks are in the server, so the CLI, the HTTP API and MCP agree. They also hold when an admin changes a role at the same moment: a manager's write that would land on a user who has just become an admin or reader changes nothing and answers `forbidden` (and if the user was made an admin and back again in between, `conflict`: `User "<name>" changed while this ran`, hint `Try again.`).

**Over MCP, an admin has a manager's reach for people.** The MCP people tools (`invite_user`, `update_user`, `remove_user`) act only on managers, editors and contributors and give only those roles, for every caller, admins included. So no AI connected over MCP can invite, change or remove an admin, the owner or a reader, make anyone an admin or a reader, or rotate the owner's key. An admin does those with the CLI or the HTTP API, where a new key lands in a terminal rather than in a chat. Refused to an admin over MCP, the answer is `forbidden` with `Over MCP, people tools change only managers, editors and contributors` (or `Over MCP, people tools give only the roles manager, editor and contributor`) and the hint `Admins and readers are managed with the CLI (femtocms users, femtocms keys) or the HTTP API.`; a manager gets the texts above. `list_users` still lists everyone.

**The owner.** Every site has one owner, the user with id `u_owner` (named `owner` at first; it can be renamed). It is always an admin. It cannot be removed or demoted, and its last active key cannot be revoked, so nobody can lock themselves out. Only the owner can create or revoke the owner's keys; another admin gets `forbidden`. Other admins are ordinary users and can be demoted or removed freely. To rotate the owner's key, run `femtocms keys create u_owner --replace` (the id keeps working after the owner is renamed). A user name cannot start with `u_`, because commands accept a user id wherever they take a name, or with `-`, which commands would read as an option.

**Keys.** A key looks like `fcms_` followed by 32 letters and digits; the role is not part of it. The server stores only its SHA-256 hash and the first 16 characters (`prefix`). One user may hold many keys, for example one per AI agent or server: give each a `label` (up to 64 characters, such as `claude-code`, `cursor` or `site-server`) to tell them apart and revoke the right one. A label is only a note; it takes no part in authentication or authorship. `--replace` revokes the user's other keys when it creates the new one, which rotates a key.

A key can also be a **child** of another key: connecting claude.ai or ChatGPT by OAuth creates one (see [Connect claude.ai or ChatGPT](#connect-claudeai-or-chatgpt-oauth)). `keys list` shows it with `via <parent key id>` (and the app's host when it came from OAuth, for example `via k_abc (chatgpt.com)`). Revoking a key revokes its children. Children are not exported, so `deploy` does not move them.

**Remove and restore.** Removing a user revokes all of their keys at once and keeps their records and history, so their entries and revisions still show their name. `users add` with the name of a removed user brings that user back with the given role (the output says "Restored"); their old drafts are theirs again, and the old keys stay revoked: make a new key with `keys create`.

**Onboarding a teammate:** `femtocms users add <name> --role contributor` (or `--role editor`, `--role manager`), then `femtocms keys create <name> --invite`. Over MCP, a manager or admin does both in one call for a manager, editor or contributor: `invite_user` creates the user (or brings back a removed one), makes a key and returns the same message (see [MCP tools](#mcp-tools)). The second command prints a short, client-neutral note for the teammate: the site name, the person's name and role, the CMS URL, the new key, a link to this reference (for the installed version) and one line about what the role can do. It names no client: the receiving AI chooses MCP, the HTTP API or the CLI from this reference, and finds collections, fields and its own role details through the API. Add `--website <url>` (an absolute http or https URL, only with `--invite`, not stored) to add a line that names the public website whose pages show the CMS content. Example for a contributor:

```text
You have a key for the femtocms CMS "cafe", as hanako (contributor).
CMS:     https://cafe.example.workers.dev
Website: https://cafe.example.com   (its pages show the CMS content)
Key:     fcms_Q7mZk2Rt9XwLp4Vb8NcHy3Ds6Gf1Ja5E
How to use it (MCP, HTTP API or CLI; use what your environment supports):
  https://unpkg.com/femtocms@<version>/docs/reference.md
Contributors write drafts and request a review; an editor or the owner publishes.
Keep this key private.
```

The message contains only the new key. It warns when the connection is the local site, which a teammate cannot reach: run it against your deployed site. `--invite` works for contributor, editor, manager and admin; for a reader it is an error, because readers cannot use MCP (use the key in a server and read through the HTTP API). With `--json` the output is `{ key, info, message }`.

**Review requests.** A contributor cannot publish, so when a draft is ready, and the human has approved its preview, it asks for a review. The entry stays a draft with `reviewRequested: true`; an editor, manager or admin looks at it (list the drafts waiting with `status=pending`, open the preview URL) and publishes it. Publishing clears the flag; edits keep it. Withdraw a request with `withdraw-review`.

**Who did it.** `createdBy` is the name of the user who created the entry and `updatedBy` the name of the user who last changed its content. They are stored as user ids and shown as the user's current name, so a rename changes what they show. They are null when the user is unknown (for example an entry imported from a file without authorship). Entries show `createdBy`, `updatedBy` and `reviewRequested` only to contributor, editor, manager and admin keys.

**An author on the public site** must be a field you add yourself, a `select` (or `text`) field such as `author`. Never use `createdBy` or `updatedBy` for this: they are staff-only and are not in public responses.

Keys have no expiry; to take one away, see [Security notes](#security-notes).

#### From build to handover

femtocms is often built by one company and used by another: a web production company makes the site, and its client runs it. The roles fit that:

1. The production company deploys the site. Whoever deploys is the owner (`u_owner`), an admin.
2. It designs the collections and pages and enters the first content.
3. At delivery it adds the client's top person as a manager and sends the invite: `femtocms users add <name> --role manager`, then `femtocms keys create <name> --invite` (optionally with `--website <url>` to name the public website), and mails the message to that person.
4. From then on the manager looks after the client's own people from their AI client (claude.ai, ChatGPT, Claude Desktop, or a terminal): "invite Tanaka-san as an editor and email her the invite", "remove Suzuki-san, he has left". The AI calls `invite_user` and sends the message with its own tools (femtocms sends no email). When the manager leaves, they invite their successor as a manager and step down or remove themselves. They empty the trash when they choose.
5. The production company keeps admin for the structure (collections, deleting media, the rebuild webhook, export and import) and keeps the Cloudflare account (`upgrade`, `destroy`). A manager can never change, remove or lock out an admin, and can never make anyone an admin, and over MCP no AI can (an admin's included), so the production company always keeps its way in.

So a new hire, a departure or a new person in charge on the client's side needs no request to the production company.

## CLI

`npx femtocms <command>`. Add `--json` to any command for machine-readable output, `--profile <name>` to pick a saved site, and `--local` to use the local site started by `dev` in this folder.

| Command | What it does |
|---|---|
| `dev [--port <n>] [--site <dir\|none>] [--plan <free\|paid>]` | Runs the site on this machine at `http://127.0.0.1:8787` (or `--port`), with no Cloudflare account. `--plan`: the caps of which Workers plan the local site uses (default: paid; see [Workers plan](#workers-plan)). `--site <dir>` also serves a site folder with its embeds rendered, as production would (see [Serving your site](#serving-your-site)). Data lives in `.femtocms/` (git-ignored automatically). The first run creates the owner key. Stop it with Ctrl-C; when it runs in the background (for example started by an AI agent), send SIGTERM or SIGINT to the PID it prints when ready (`kill <pid>`; not by name, which can stop another project's dev), which also stops the local server it started. `--json` prints the same details, `pid` included. |
| `dev --reset` | Starts the local site over: deletes its database and media and makes a new one with the current schema. It keeps `.femtocms/`'s port, production link and key (a key that is not in the current format is replaced), and clears the transfer mark, so the next `deploy` copies the content again. It refuses while a local server answers on the port. Used when [moving content from an older site](#schema-version). |
| `deploy [--name <name>] [--account <id>] [--site <dir\|none>] [--plan <free\|paid>]` | Creates production on Cloudflare (with `cf`) and saves the connection; an AI may run it, but the first Cloudflare sign-in needs a person (browser approval) and so does enabling R2 (payment method in the dashboard). The first time, and only while production is empty, it copies the local content, users and keys to production, except the local owner key (production gets its own). It lists files that still contain `127.0.0.1:<port>` but never edits them. Afterwards, commands from this folder talk to production. `--name` (default: the production this folder is linked to, else `femtocms`) names the Worker, D1 database, R2 bucket and the profile, so one account can hold several sites. If your login can reach several Cloudflare accounts, `deploy` asks which one to use; `--account <id>` (or the `CLOUDFLARE_ACCOUNT_ID` environment variable) picks it up front, so `deploy` also runs from an AI agent or CI. To use a custom domain, see [Custom domain](#cloudflare-login-and-the-tools-femtocms-uses). `--site <dir>` serves a site folder from the same Worker (see [Serving your site](#serving-your-site)). `--plan`: the Cloudflare Workers plan of the account (default: detected; it sets the site's list and batch maximums, see [Workers plan](#workers-plan)). When it replaces the Worker of an existing production, it prints the same [action-needed notes](#upgrade) as `upgrade`. |
| `upgrade [--site <dir\|none>] [--plan <free\|paid>]` | Checks the database's schema version, applies new database migrations, then deploys the Worker bundled with the installed package (with `cf`). While the site has a [webhook](#rebuild-webhook), the Worker keeps its minute Cron Trigger. A database made by an older femtocms is refused with the [short message](#schema-version) and nothing is changed. A site served with `--site` is deployed again from the folder `.femtocms/` remembers (see [Serving your site](#serving-your-site)). It detects the [Workers plan](#workers-plan) again (`--plan` sets it instead), and at the end prints what else to change (see [Upgrade](#upgrade)). |
| `destroy [--confirm <worker-name>]` | Deletes the Worker, D1 database and R2 bucket (see [Uninstall](#uninstall)). It asks you to type the Worker name; `--confirm <worker-name>` gives it up front for AI agents and CI (a mismatch deletes nothing). |
| `login --url <url> --key <key> [--name <profile>]` | Saves an existing site on this machine. The key is checked with `GET /api/me` first, and any role can log in; it prints the user's name and role. |
| `logout [--name <profile>]` | Removes a saved profile. |
| `users list` | One row per user, everyone included: name, role, state (active or removed), number of active keys (`-` for a user the caller cannot manage), created. Manager or admin. |
| `users add <name> --role <admin\|manager\|editor\|contributor\|reader>` | Adds a user, or brings back a removed one with that name ("Restored ..."). It creates no key. Like every `users` and `keys` command it takes a manager or admin key; a manager acts only on managers, editors and contributors (see [Users and roles](#users-and-roles)). |
| `users set-role <name> <role>` / `users rename <name> <new-name>` | Change a user's role (all their keys follow), or their name (history follows). The owner's role cannot change. |
| `users remove <name> [--yes]` | Removes the user and revokes all their keys; their records stay. It asks you to type the name; without a terminal pass `--yes`. The owner cannot be removed. |
| `keys create <user> [--label <text>] [--invite [--website <url>]] [--replace]` | Creates a key for an existing user and prints it once (an unknown user is an error: run `users add` first, it never creates a user). `--label` names what uses the key. `--invite` prints the short handover message for the person instead of the bare key; `--website <url>` adds the public website to it. `--replace` revokes the user's other keys. See [Users and roles](#users-and-roles). |
| `keys list [user]` / `keys revoke <id>` | List keys (id, user, label, prefix, created, last used, state) or revoke one. A manager sees only the keys of the users they may manage. The owner's last active key cannot be revoked. |
| `collections list \| get <name> \| create \| update <name> \| delete <name>` | Manage schemas. `update <name> --file <f>` replaces the field list; a field may carry `renamedFrom`, and `--allow-remove <field>` (repeatable) confirms removing a field that holds values (see [Fields](#fields)). `create` takes `--file` (JSON or YAML), or `--name`, `--label`, `--kind` and repeated `--field name:type[:required]`, or `--preset news` (a `news` collection with `title` (text, required, up to 80 characters), `photo` (image) and `body` (markdown); other flags override the preset). |
| `check <file...> [--url <url>]` | Reads landing-page HTML files the way `embed.js` would and asks the site's public API, without a browser, whether the embeds will show anything: the `embed.js` script is reachable, the collection and its fields exist, there are published entries, and `data-href` links lead to an article page (which is checked too). It warns when an `<img data-field>` is bound to a `file` field (use `<a data-field>`), and when a `data-document-title` entry embed names a collection with no `title` field. Prints what passed and what did not; the exit code is 1 when a problem is found. Warns while a page still points at the local server. A page that loads `/embed.js` (a site served by `deploy --site` or `dev --site`) is checked against the address given with `--url <site URL>`; without it, the API checks are skipped with a warning. |
| `guide [topic]` | Prints short, copy-pasteable steps for a task and writes nothing. `femtocms guide news` shows how to add news to a landing page: start `dev`, create the collection with `--preset news`, add entries, the list and article-page HTML, CSS classes, `check`, and `deploy`. It uses the URL of the local site in this folder. Without a topic it lists the topics. |
| `entries list <collection>` | Options `--limit` (entries per page: default 10; up to 100 on Workers Free, 1,000 on Workers Paid; a larger number is lowered), `--offset`, `--sort`, `--filter k=v`, `--fields`, `--expand`, `--status draft\|published\|pending\|all`. Lists published entries by default; `pending` lists the drafts waiting for review. It asks for the count (`total=1`) and prints `Total:`, and `More: --offset <n>` when another page follows (`--json` has `nextOffset`). Markdown fields come as their source. |
| `entries batch <collection> --file <items.json>` | Creates or updates the entries in a JSON array of items (`-` reads stdin). Sent in batches of the site's size (25 on Workers Free, 1,000 on Workers Paid); each batch is all or nothing; the file as a whole is not. It prints a line per batch and stops at the first batch that fails. See [Saving many entries at once](#saving-many-entries-at-once). |
| `entries get <collection> [id]` | One entry by id or slug (omit the id for a `single` collection). |
| `entries create <collection>` / `entries update <collection> <id>` | Body from `--data <json>`, `--file post.md` (YAML front matter becomes fields, the body goes to `--body-field`) or `--set k=v`. Also `--slug`, `--published-at <iso>`, `--unpublish-at <iso>` (`none` clears it), `--publish`. |
| `entries delete \| publish [--at <iso>] [--until <iso>] \| unpublish <collection> <id>` | Trash, publish (`--at` with a future time schedules it, `--until` takes it down from the public at that time, see [Entries](#entries-drafts-and-publishing); include a time zone offset such as `+09:00`, otherwise the time is UTC), or turn back into a draft. |
| `entries request-review \| withdraw-review <collection> <id>` | Ask for a review of a draft, or take the request back. |
| `entries revisions <collection> <id> [revisionId]` / `entries restore-revision <collection> <id> <revisionId>` | List an entry's earlier versions (newest first), show one with its data, or bring one back. See [Revisions](#revisions). |
| `media upload <file> [--alt <text>] [--filename <name>] [--resume <uploadId>] [--new]` / `media upload --url <url> [--alt <text>] [--filename <name>]` | Upload a local file of any size (streamed in one request up to 64 MiB, in 32 MiB parts above that, with progress on a terminal), or let the server download a URL. A session upload prints its `uploadId` and the command to continue it when it starts and again if it fails: run that with `--resume`. The media type comes from the extension of the stored file name, so keep the extension when you use `--filename`. A file the site already holds is not sent again (`Already uploaded: <id> (same file)`); `--new` uploads it as a second item. See [Media and files](#media-and-files). |
| `media replace <id> <file> [--filename <name>] [--resume <uploadId>]` / `media replace <id> --url <url>` | Put a new file under the same media id (editor, manager or admin): a new version, so entries and pages follow it. `--alt` does not exist: the alt text stays (use `media update`). |
| `media versions <id>` / `media restore <id> --version <n>` | List the kept versions (newest 10), or make an earlier one current again as a new version (editor, manager or admin). |
| `media update <id> --alt <text>` / `media list` | Change the alt text (editor, manager or admin), or list media (`media list` asks for the count and prints `Total:`). |
| `media delete <id...> [--force]` | Moves 1 to 100 media items to the trash (admin), all or nothing (`media prune` clears unused files in bulk). Refuses media that entries use and lists where, unless `--force`. See [Media and files](#media-and-files). |
| `media prune [--apply] [--ignore-trashed]` | Lists media that no entry uses and that is at least 1 hour old (admin). With `--apply` it checks again and moves what is unused at that moment to the trash. See [Trash](#trash) for what counts as in use. |
| `usage` | Shows how big the database and the media are next to the Cloudflare limits (D1 500 MB on Workers Free and 10 GB on Workers Paid, R2 10 GB of free storage), warns when the database passes 400 MB (80 % of the Workers Free limit), and shows how many media files are in use, unused, recent or trashed. |
| `preview <collection> <id> [--ttl <seconds>]` | Prints a time-limited preview URL for a draft (default 24 hours, up to 2592000 seconds = 30 days), its token, and the entry's page on the website with the token (from the collection's `href`; without one, how to add the token to a page that loads embed.js). |
| `trash list \| restore <id> \| empty` | Trash management. `empty` deletes everything in the trash for good (manager or admin), with no confirmation. |
| `webhook [url] [--clear]` | Shows, sets or removes the [rebuild webhook](#rebuild-webhook) of the production site (admin only). Setting it also registers the Worker's minute Cron Trigger with `cf`; the local site is refused. |
| `php --out <dir> [--base <path>]` | Makes a site folder servable from a PHP host (Apache), at the domain's root or, with `--base /lp/`, in a subfolder beside an existing site: writes `femtocms.php`, its `femtocms-config.php` with a new reader key, and `.htaccess` rules, and never overwrites your files. Production only. See [PHP hosting](#php-hosting). |
| `export [--out <dir>]` / `import <dir>` | Backup and rebuild (import works only into an empty site), see [Export and import](#export-and-import). The export holds user names, roles and key hashes: keep it private. |

### Workers plan

A site's list and batch maximums follow the Workers plan of its Cloudflare account: lists up to 100 and batches up to 25 on Workers Free, 1,000 and 1,000 on Workers Paid. (A batch costs CPU per item: on real Workers a 100-item batch of 2 KB entries took about 20 ms, over Workers Free's 10 ms per request.)

- **Detected by `deploy` and `upgrade`.** Before deploying the Worker they ask Cloudflare (`cf accounts subscriptions get`) for the account's subscriptions; the account is on Workers Paid only when one is the account's `workers_paid` plan (every page of the list is read). They print one line before deploying, for example `Workers plan: Paid (detected): lists up to 1,000, batches up to 1,000`.
- **`--plan free|paid`** on `deploy` and `upgrade` sets it instead of detecting.
- **The plan used** is, in this order: `--plan`; else the detected plan; else (detection failed: a cf error, a login without permission, an answer that cannot be read to the end) the plan the last `deploy` or `upgrade` stored on this machine (in the profile, detected or given with `--plan`); else Free. The line says which, with the reason a detection failed and how to change it with `--plan`. A plan given with `--plan` or detected is stored for next time; a fallback stores nothing.
- **Every `deploy` and `upgrade` detects again,** so a site whose account went down to Free gets the Free maximums at the next run whose detection works. When detection keeps failing, it keeps the stored plan: run the command with `--plan free` after a downgrade. Between runs a site keeps the maximums it was deployed with.
- **Only the CLI sets it.** The plan is a setting of the Worker (`PLAN`); a missing or unknown value means Free. The HTTP API and MCP can read it (`GET /api/me` answers `plan` and `limits`) but cannot change it.
- **Local `dev`** uses the Workers Paid caps (`dev --plan free` uses the Free ones). A script that works locally with 1,000 still works on a Free site: lists are lowered to 100 (follow `nextOffset`), and `entries batch` sends batches of the site's size; a direct `POST /api/<collection>/batch` of more than 25 items is refused there.

Connection details are saved in `~/.config/femtocms/config.json` (mode 0600), one profile per site. A command picks its site in this order: the environment variables `FEMTOCMS_URL` and `FEMTOCMS_KEY` (handy in CI), then `--profile`, then `--local` (the local site started by `dev`), then a `.femtocms/` folder in the current directory (or a parent) (the local site, or production once you have run `deploy`), then the current profile.

## HTTP API

Base: `https://<your-site>/api`, JSON in and out. `GET /api/collections/<name>` returns the shape of one collection.

- Authenticate with `Authorization: Bearer <key>`. The role of the key's user (reader, contributor, editor, manager, admin) decides what it can do: [Users and roles](#users-and-roles). `GET /api/me` returns `{ user: { id, name, role }, plan, limits: { list, batch } }` for any valid key (401 otherwise): `plan` is `"free"` or `"paid"` (see [Workers plan](#workers-plan)), `limits.list` the most entries a list page holds and `limits.batch` the most items a batch takes.
- Published entries of public collections need no key.
- Collections: `GET/POST /api/collections`, `GET/PATCH/DELETE /api/collections/:name`.
- Entries: `GET/POST /api/:collection`, `GET/PATCH/DELETE /api/:collection/:idOrSlug`, `POST /api/:collection/:id/publish`, `POST /api/:collection/:id/unpublish`, `POST /api/:collection/:id/preview` (`{ url, token, expiresAt, pageUrl }`; `pageUrl` is the entry's page from the collection's `href` with `?preview=`, or `null`), `POST /api/:collection/:id/review` (request a review of a draft), `DELETE /api/:collection/:id/review` (withdraw it), `POST /api/:collection/batch` (`{ items }`: up to 100 items on Workers Free, 1,000 on Workers Paid, at most 10 MB; answers `{ items: [{ id, slug, result, status }], warnings }`; all or nothing: a failing item makes it `422 validation_failed` with `error.items`, and nothing is saved; see [Saving many entries at once](#saving-many-entries-at-once)). `GET /api/:collection/:idOrSlug` takes `fields`, `expand`, `html` and `preview`; with `html=1` a Markdown field comes only as HTML in `html.<field>`. A `single` collection uses `GET/PUT /api/:collection`. Write answers carry the Markdown source, never `html`.
- Revisions (contributor, editor, manager and admin keys, see [Revisions](#revisions)): `GET /api/:collection/:id/revisions` (`{ items }`, newest first), `GET /api/:collection/:id/revisions/:revisionId`, `POST /api/:collection/:id/revisions/:revisionId/restore` (returns the entry).
- List parameters: `limit` (entries per page, default 10, up to 100 on Workers Free and 1,000 on Workers Paid; a larger number is lowered to the site's maximum, and `GET /api/me` shows which plan the site is on; local `dev` uses the Paid maximum), `offset` (default 0), `sort` (for example `sort=-publishedAt,title`; `-` means descending), `filter[field]=value` or `filter[field][gte]=1000` (operators `eq ne lt lte gt gte contains in`), `fields` (the data fields to return, comma-separated; `id`, `slug`, `status` and the dates always come, names that are not fields are ignored, and an empty `fields=` returns no data field), `expand` (one level; the entry then lists the replaced fields in `expanded`), `status` (`draft`, `published`, `pending`, `all`; staff keys only; default `published`; `pending` is the drafts with a review request), `total=1`, `html=1`. Any other name is refused with `400`; names that start with `_` are ignored (for cache busting).
- The default order is newest `publishedAt` first (drafts, which have none, last), then newest created, then `id`. Every order ends with `id`, so pages never overlap.
- The answer is `{ items, limit, offset, hasMore }`, plus `nextOffset` when `hasMore` is true, and `total` with `total=1`. `limit` is the limit used. Counting reads every matching row, so ask for `total` only when you need the number (a "Load more" button needs `hasMore`, not `total`).
- Every page holds `limit` entries, except the last. `hasMore: false` means the list has ended. While `hasMore` is true, ask again with `offset` set to `nextOffset`.
- `fields` names the data fields you want. `id`, `slug`, `status` and the dates always come with the entry, whatever `fields` is. Fewer fields make a page smaller and faster.
- Every list shows only published entries, unless a staff key passes `status` (`status=draft`, or `status=all` for both).
- Markdown fields come as their source in `data.<field>`; with `html=1`, only as HTML in `html.<field>` (see [Markdown fields](#without-the-embed-plain-fetch)).
- On/off parameters (`total`, `html`, `force`, `new`) take `1` or `true` for on and `0` or `false` for off. Any other value is refused with `400`.
- `GET /api/:collection`, `GET /api/:collection/:idOrSlug` and `GET /api/media` refuse a query parameter they do not know with `400` (`Unknown query parameter "order"`, with a hint listing the names they take); names that start with `_` are ignored. Other routes ignore unknown names.
- Public collections need no key. Never put a key in browser code: anyone can read it.
- Media: `POST /api/media?filename=<name>` (the raw file as the body, `Content-Length` required; or without `filename`: multipart `file`, or JSON `{ url }` / `{ base64, filename }`; the multipart and base64 forms are limited to 20 MB; the same bytes as an existing item answer `200` with that item and `existing: true`, `?new=1` makes a new one), `GET /api/media` (answers `{ items, limit, offset, hasMore }`, plus `total` with `?total=1`; with `md5=<32 hex>&size=<bytes>`: only the items with those bytes), `PATCH /api/media/:id` (`{ alt }`, editor, manager or admin), `DELETE /api/media/:id[?force=1]`, `POST /api/media/delete` (`{ ids, force? }`, admin; 1 to 100 ids, all or nothing, refused for media that entries use unless `force`), `POST /api/media/prune` (`{ apply?, ignoreTrashed? }`, admin; lists unused media, or with `apply: true` moves it to the trash). Upload sessions for large files: `POST /api/media/uploads`, `GET /api/media/uploads/:uploadId`, `PUT /api/media/uploads/:uploadId/parts/:n`, `POST /api/media/uploads/:uploadId/complete`, `DELETE /api/media/uploads/:uploadId`. Versions (editor, manager or admin to change): `POST /api/media/:id/replace` (the same bodies as an upload; an `alt` is ignored; the answer carries `warning` when the type changed), `GET /api/media/:id/versions` (`{ items }`), `POST /api/media/:id/versions/:n/restore`. `PUT /api/media/:id?filename=<name>` is the import's upload (see [Export and import](#export-and-import)). Files are served from `/media/:id/:filename` (`?v=<n>` for a version): see [Media and files](#media-and-files).
- Usage: `GET /api/usage` (database size, media sizes by in use / unused / recent / trashed / unfinished uploads, `storageWarning`, `databaseWarning` (D1 at 400 MB or more, 80 % of the Workers Free limit; Workers Paid allows 10 GB), entry counts, and `imageFieldIssues`: image fields that hold a file that is not an image; contributor, editor, manager or admin).
- Trash: `GET /api/trash`, `POST /api/trash/:id/restore`, `DELETE /api/trash` (empty the trash, manager or admin; it takes no `confirm`, and one sent by an older client is ignored). `POST /api/reset` (admin; used by `destroy`) moves everything to the trash and takes no `confirm` either.
- Users and keys (manager or admin; a manager only for managers, editors and contributors, see [Users and roles](#users-and-roles); `:user` is a user id `u_...` or a name):

  | Method and path | What |
  |---|---|
  | `GET /api/users` | Users, newest first, removed ones included: `id, name, role, createdAt, removedAt`. |
  | `POST /api/users` | `{ name, role }` gives `{ user, restored }`. A new name creates the user (201). The name of a removed user brings that user back with the given role (`restored: true`, 200). The name of an active user is a `conflict`. |
  | `PATCH /api/users/:user` | `{ name?, role? }`. The owner's role cannot change. |
  | `DELETE /api/users/:user` | Remove: revokes all the user's keys in one step and keeps their records. The owner cannot be removed. Idempotent. |
  | `GET /api/keys[?user=:user]` | Keys, newest first, revoked ones included: `id, user { id, name }, label, prefix, createdAt, lastUsedAt, revokedAt`. Never the key itself or its hash. For a manager, only the keys of managers, editors and contributors; `?user=` naming anyone else is `forbidden`. |
  | `POST /api/users/:user/keys` | `{ replace?, label? }` gives `{ key, info }` (201); the key is shown only now. With `replace`, the user's other active keys are revoked in the same step. A removed or unknown user is `not_found`. |
  | `DELETE /api/keys/:id` | Revoke one key. The owner's last active key is refused. |

- Export and import (admin only): `GET /api/export`, `POST /api/import` (see [Export and import](#export-and-import)).
- Rebuild webhook (admin only): `GET /api/webhook` gives `{ url, lastSentAt, lastAttemptAt, lastStatus, lastError }` (`lastSentAt` is the last successful delivery, `lastAttemptAt` the last one tried), `PUT /api/webhook` `{ url }` stores it (without the Cron Trigger that calls it: `femtocms webhook <url>` adds that), `DELETE /api/webhook` removes it. See [Rebuild webhook](#rebuild-webhook).
- Server rendering for [PHP hosting](#php-hosting): `POST /api/render` `{ html, url, route?, preview? }` (any valid key) answers the page rendered like a served site's page: `html` (at most 1 MB) is the page, `url` the public URL it is served at (its `?slug=` picks the article; canonical links are built from it, or from the collection's `href` for a path-style article), `route` `{ key }` or `{ collection, key }` a path-style article (without `collection`, the collection whose `href` path matches `url`), `preview` a preview token. The data is always the public view (drafts only with `preview`), whatever the key's role. The response is `text/html` with status 200 (404 for a missing article), `X-Femtocms-Rendered: 1` (or `0` when nothing was rendered, including a failed render, which answers the page as it was) and `Cache-Control: private, no-store`.
- Feeds: `GET /feed/:collection` (no key, outside `/api`), see [Feeds](#feeds).
- `GET /api` returns a small JSON description of the site (name, version, API and MCP URLs) and `siteServing` (true when the Worker serves a site, see [Serving your site](#serving-your-site)). No key needed. `GET /` returns the same description without `siteServing` while no site is attached; with a site, `/` is the site.
- **Cloudflare limits.** A limit that Cloudflare itself enforces comes back as `429` with `{ "error": { "code": "limit_exceeded", "message", "hint" } }` and `Cache-Control: no-store`, never `500` or `503`. The `message` is Cloudflare's own text. The `hint` names both Workers plans. There are four cases: more D1 queries in one request than a Worker invocation may send (50 on Workers Free, 1,000 on Workers Paid; ask for less at once), the daily D1 rows read limit (5 million on Workers Free), the daily D1 rows written limit (100,000 on Workers Free), and the D1 database size limit (500 MB on Workers Free, 10 GB on Workers Paid). The daily limits reset at 00:00 UTC. They are not momentary: neither the Worker nor the CLI sends the request again, and a client should not either. MCP tools return the same error.
- **Busy database.** When D1 reports that it is overloaded (or a connection is lost, or requests queued too long), the answer is `503` with `{ "error": { "code": "unavailable", "message", "hint", "retrySafe" } }` and `Retry-After: 1`, never `500`. `retrySafe: true` means the request had sent nothing that writes, so sending it again is safe. `false` means the change may already be saved: an update or a publish can be sent again, but read first after a create (look it up by slug or unique value) so it is not made twice. The Worker itself sends a read again up to 2 times (50 to 150 ms apart) and a write never. The CLI sends a `GET`, and any request whose `503` says `retrySafe: true`, again up to 3 times (after 1, 2 and 4 seconds, or `Retry-After` if longer, up to 30 seconds), except an upload whose body is a stream, which cannot be sent twice; otherwise it prints the error and its hint. MCP tools return `unavailable` with the same fields and the AI decides.
- A path under `/api/` that no route matches answers `404 not_found`, also with an unknown key (before 0.15.0 the key was checked first and gave `401`).
- Errors: a write that finds the entry changed between its read and its write (another request got there first) fails with `conflict` (409). Read the entry again and retry. Writes that depend on the entry's current status or role (edit, publish, unpublish, review, delete, restore a revision) can return it.

## MCP tools

The MCP endpoint is `https://<your-site>/mcp` (Streamable HTTP, stateless) and needs a contributor, editor, manager or admin key (a reader key cannot connect: 403). Each role sees only the tools it may use, and the instructions the server sends are one fixed text per role; the first line names the caller (`You are connected as "hanako" (contributor) on "<site>".`). Destructive tools carry MCP's `destructiveHint` so clients can ask for confirmation.

| Group | Tools | Roles |
|---|---|---|
| Collections | `list_collections`, `get_collection` | all |
| | `create_collection`, `update_collection`, `delete_collection` | admin |
| Entries | `list_entries` (pages of up to 100 entries on Workers Free, 1,000 on Workers Paid, with `nextOffset`; `total: true` adds `total`), `get_entry`, `create_entry`, `update_entry`, `save_entries` (create or update up to 25 entries on Workers Free, 1,000 on Workers Paid, in one call, all or nothing; `destructiveHint`; see [Saving many entries at once](#saving-many-entries-at-once)), `delete_entry`, `get_preview_url`, `request_review`, `withdraw_review`, `list_revisions`, `get_revision`, `restore_revision` | all (what each may change follows [Users and roles](#users-and-roles)) |
| | `publish_entry`, `unpublish_entry` | editor, manager, admin |
| Media | `upload_media` (from a URL or base64, with alt text; the same file again returns the existing item with `existing: true`, `new: true` makes a second one), `list_media` (`total: true` adds `total`), `list_media_versions` | all |
| | `update_media` (change alt text), `replace_media` (new file under the same id, from a URL or base64), `restore_media_version` | editor, manager, admin |
| | `delete_media` (`ids` or `id`, `force`; refuses media that entries use unless `force`; answers `{ trashed }`) | admin |
| | `prune_media` (list unused media; with `apply`, move it to the trash) | admin |
| | `get_usage` (database size, media sizes by in use / unused / recent / trashed, entry counts; `databaseWarning`; its description names the limits of both Workers plans: D1 500 MB on Free and 10 GB on Paid, and R2 10 GB) | all |
| Trash | `list_trash`, `restore_from_trash` (entries for contributors, editors and managers; admins also restore media and collections) | all |
| | `empty_trash` (no confirmation) | manager, admin |
| People | `list_users` (everyone, removed users included), `invite_user` (`user`, `role?` (default editor), `label?`, `website?`, `replace?`; returns `{ user, keyId, message }`), `update_user` (`user`, `role?`, `name?`), `remove_user` (`user`) | manager, admin |

The people tools are for managers and admins, and act only on users whose current role is `manager`, `editor` or `contributor`, giving only those roles, for every caller: an admin's AI has a manager's reach here (see [Users and roles](#users-and-roles)). Admins, the owner and readers are changed with the CLI or the HTTP API; over MCP that is `forbidden` (hint: `Admins and readers are managed with the CLI (femtocms users, femtocms keys) or the HTTP API.`). So a prompt-injected session can never mint an admin key or rotate the owner's key, and it is held back further by `destructiveHint` on `invite_user`, `update_user` and `remove_user`, which lets the client ask the person before the call. `invite_user` creates the user when the name is new, brings back a removed user of that name, or gives an active user a new key; it returns the same `message` as `keys create --invite` (with a Website line when `website` is given), to send to that person only. Re-inviting never changes a role: a different `role` for an active user is a `conflict` (use `update_user`). `replace: true` also revokes the user's other keys; on yourself, that includes the key the session is connected with, so the connection ends. Every check runs before anything is written, so a refused invite leaves no user behind. `remove_user` revokes all of the user's keys; `invite_user` with the same name brings them back with a new key. Listing keys, revoking a single key, and the rebuild webhook (it sends requests to a URL of its choosing) stay with the CLI and the HTTP API. `list_entries` also takes `status` `pending`. MCP tools never return HTML: Markdown fields come as their source, and the tool texts and instructions carry the site's own maximums. `delete_*` tools only move items to the trash. `empty_trash` takes no confirmation; the instructions tell the AI to call it only when the person asked to empty the trash.

### Connect claude.ai or ChatGPT (OAuth)

Clients that cannot send a header connect with OAuth 2.1 instead of a pasted header. Add `https://<your-site>/mcp` as a custom connector (choose OAuth; if asked for a client type, CIMD). The client opens `https://<your-site>/oauth/authorize`: paste a contributor, editor, manager or admin key there. A read key is refused. The site must be reachable from the internet, so the local `dev` site does not work for claude.ai.

The app gets its own key, named after the app, as a child of the key you pasted: `keys list` shows it with `via <parent key id>`, and it has the same role. `keys revoke` stops it, and revoking the pasted key stops it too. Connecting the same app again with the same key replaces its earlier key. The child is not exported and `deploy` does not move it: connect again on the production site. Only clients that identify themselves with an https URL (client ID metadata documents) are supported: there is no dynamic registration, no refresh token and no scope.

Things to know:

- Only a manager or admin can list and revoke keys (a manager those of managers, editors and contributors). A contributor or editor who wants an app cut off asks a manager or admin.
- Disconnecting in claude.ai or ChatGPT does not revoke the app's key on the site. Revoke it with `keys revoke`.
- Reconnecting replaces the earlier key for the same (pasted key, app). If two machines use the same app with the same pasted key, each connect knocks the other out: use one key per machine.
- One level only: pasting an app's key makes a sibling under the same parent, not a grandchild.
- PKCE with S256 is required.

## Embed

```html
<div data-femtocms="news" data-limit="5" data-href="/news/{slug}"></div>
<script src="https://<your-site>/embed.js" defer></script>
```

| Attribute | Meaning |
|---|---|
| `data-femtocms` | Collection name (required). |
| `data-limit` | Number of entries, 1 to 100 (default 5). |
| `data-sort` | Order, as in the API's `sort`: field names separated by commas, `-` for descending, e.g. `order` or `-price,title` (default `-publishedAt`, newest first). |
| `data-fields` | Comma-separated fields to show, in order. Default `publishedAt,title`. `publishedAt`, `createdAt` and `updatedAt` are shown as dates. A data field is shown as text when its value is a string or a number (text, textarea, number, datetime, a single select), a Markdown field as its HTML (`.fcms-body`, after the row's link), an image as an `<img>`, and any other file (a `file` field) as a link `<a class="fcms-file">` with the file name and size; other values (lists, multiple selections, references, JSON) are skipped. |
| `data-href` | Link template such as `/news.html?slug={slug}` or `/news?id={id}`; any field name works in braces, a reference field's own field too (`/authors/{author.slug}` expands `author`), and values are URL-encoded. Without it, items are not links. femtocms does not serve article pages itself; use the [article embed](#article-page) on your own page. |
| `data-locale` | Locale for dates and numbers (default: the page's `<html lang>`). |
| `data-time-zone` | Time zone for dates, such as `Asia/Tokyo`, on the element or on `<html>`. Without it the browser uses the visitor's zone and a [server render](#serving-your-site) uses UTC, so set it when pages are rendered on a server. An unknown zone is ignored with a console warning. |
| `data-date-format` | Shape of the dates, such as `yyyy.MM.dd` or `M月d日（E） HH:mm`, on the element or on `<html>` (see [Date formats](#date-formats)). Without it, dates are the locale's default numeric date (`11/26/2026` for `en-US`). |
| `data-number-format` | Shape of the numbers: `number` (`9,570`) or `currency:<code>` such as `currency:JPY` (`￥9,570` for `ja`), on the element or on `<html>` (see [Number formats](#number-formats)). Without it, numbers are shown as stored (`9570`). |
| `data-empty` | Message shown when there are no entries. |
| `data-filter` | Only entries that match, e.g. `category=menu` or `category=event&price[gte]=1000` (same operators as the API's `filter`: `eq ne lt lte gt gte contains in`). Inside an article page's template the values may use the article's values, e.g. `publishedAt[lt]={publishedAt}` (see [Lists inside an article](#lists-inside-an-article-previous-next-and-related-entries)). |
| `data-pager` | `more`: a "Load more" button that appends the next `data-limit` entries. |
| `data-more-label` | Text of the button (the default follows the locale: `もっと見る` for Japanese, `Load more` otherwise). |

The script renders `<ul class="fcms-list">` with `<li class="fcms-item">`; links are `.fcms-link`, the title is `.fcms-title`, dates are `<time class="fcms-date">`, other fields are `.fcms-field` plus `.fcms-field-<name>`, images are `.fcms-image`, files are `.fcms-file` with `.fcms-file-name` and `.fcms-file-size` inside (a file shown inside a linked row is a `<span class="fcms-file">`, because a link cannot sit inside a link), and the empty message is `.fcms-empty`. The load-more button is `button.fcms-more`. The built-in markup is a default template that goes through the same rendering as your own [template](#templates-your-own-markup), so its elements carry `data-field` (and the link carries `data-href`), and images get `width` and `height` when the media has them. `data-fields` may also name `id`, `slug` and `status`. The built-in CSS is minimal and uses `:where()`, so any rule you write wins. When the script is loaded from another host, set `window.FEMTOCMS_BASE = "https://<your-site>"` first. Call `window.femtocms.refresh()` to render again, for example after inserting new elements.

An element a server already rendered carries `data-femtocms-rendered` (see [Serving your site](#serving-your-site)). The script leaves it as it is and only wires its "Load more": the server writes `data-femtocms-offset` and, when there is a next page, `data-femtocms-more="1"`, and keeps the item `<template>` as the element's last child so the next page can use it. For a page rendered by 0.15, which wrote `data-femtocms-total` instead, `embed.js` still reads that, so a cached page keeps its "Load more". An older `femtocms/render` talking to a 0.16 Worker cannot tell that a next page exists, so upgrade it together with the Worker.

### What an embed asks for

A list asks the API only for the fields its markup reads, with `fields=` (names sorted), plus `html=1`:

- With a [template](#templates-your-own-markup): the first name of every path the template binds, from `data-field` (hidden elements too), `data-if`, `data-class`, the `{placeholders}` of `data-href` and of a nested list's `data-filter`, and `data-each`. `author.name` asks for `author` (and expands it). Names inside a `<template data-each>` are the item's and ask for nothing more; a nested list's own template asks for its own list.
- Without one: the names in `data-fields` (default `publishedAt,title`) and the `{placeholders}` of `data-href`. `data-href="/authors/{author.slug}"` asks for `author` and expands it, as in a template.

The entry's `id`, `slug`, `status` and dates always come, and names that are not fields are ignored, so a list that reads only those sends them anyway (`fields=publishedAt,slug`), and one that reads nothing sends an empty `fields=`. To show a field, bind it in the markup; a Markdown field a template names, even on a `hidden` element, comes as HTML. An [article](#article-page) embed asks for every field: the page title and, on a server render, the [head tags](#serving-your-site) read the entry, not only the markup.

### Article page

Make one page on your site (for example `news.html`) and paste:

```html
<div data-femtocms-entry="news" data-empty="Article not found"></div>
<script src="https://<your-site>/embed.js" defer></script>
```

and point the list at it with `data-href="news.html?slug={slug}"`. The page reads `?slug=` from its own URL, fetches that published entry and renders `<article class="fcms-entry">` with the title (`<h1 class="fcms-title">`), the date (`<time class="fcms-date">`) and every Markdown field as HTML (`<div class="fcms-body fcms-field-<name>">`). As in the list, these elements are a default template, so they carry `data-field` and images get `width` and `height`.

| Attribute | Meaning |
|---|---|
| `data-femtocms-entry` | Collection name (required). |
| `data-slug` | Show this slug or id instead of reading it from the URL. |
| `data-fields` | Fields to show, in order. Default: `title`, `publishedAt`, every image field, then every Markdown field, then every file that is not an image. Markdown fields are rendered as HTML, other fields as in the list. |
| `data-document-title` | Present: set the page's `<title>` to `<article title> \| <current title>`. |
| `data-locale` | Locale for dates and numbers. |
| `data-time-zone`, `data-date-format`, `data-number-format` | As in the list. |
| `data-empty` | Message shown when the entry does not exist, is a draft, or no slug was given. |

Without a slug, a `single` collection shows its one entry, so `<div data-femtocms-entry="about"></div>` works for an About page. Drafts are not shown. To check a draft on your real page design, add the token from `femtocms preview` (or the MCP tool `get_preview_url`) to the page URL: `news.html?slug=<slug>&preview=<token>`. Markdown HTML is produced by the CMS with raw HTML escaped and unsafe links removed; it is the only markup the script inserts. The content is rendered by JavaScript, so search engines may not index it as well as server-rendered pages.

### Templates: your own markup

Put one `<template>` inside a list (`data-femtocms`) or an article page (`data-femtocms-entry`). The script then renders a copy of it for each entry instead of its built-in markup.

```html
<div data-femtocms="news" data-limit="6" data-pager="more">
  <template>
    <a class="card" data-href="news.html?slug={slug}">
      <span class="badge" data-class="category"></span>
      <time data-field="publishedAt"></time>
      <img data-field="thumbnail">
      <h3 data-field="title"></h3>
      <p data-if="author.name">by <span data-field="author.name"></span></p>
    </a>
  </template>
</div>
```

| Attribute | Meaning |
|---|---|
| `data-field="name"` | Fills in the value. Strings and numbers go in as text (a number shaped by `data-number-format` when one applies, see [Number formats](#number-formats)); multiple selections are joined with ", ". An `<img>` gets the image's `src`, `alt`, `width`, `height` and `loading="lazy"` (attributes written in the template win), and an `<img>` with no image, or with a file that is not an image, is removed. An `<a data-field="brochure">` gets `href` set to the file's `url` and, when it has no content, the file name as its text (any media, an image too); an element with text or an element inside keeps it (whitespace alone counts as no content), so put your own label inside to avoid the file name. `<audio>`, `<video>` and `<source>` get `src` set to the `url`, and are removed when the field has no media (an empty player is a broken element). A `<time>` gets a `datetime` attribute (the stored ISO value) and a readable date, shaped by its own `data-date-format` when it has one (see [Date formats](#date-formats)). Markdown fields get the HTML the CMS rendered, also for expanded references (`author.body`). Only entries the API returned get this: an object of the same shape stored inside a `list` or `json` value goes in as text. |
| `data-if="name"` | Removes the element when the value is empty, `false`, `null` or an empty array (`0` is kept). `data-if="!soldOut"` inverts it. |
| `data-class="name …"` | Adds the value as a class: `category-menu` when `category` is `menu`, or just `soldOut` when the value is `true`. Characters other than letters, digits, `_` and `-` are dropped. |
| `data-href="…{name}…"` | Builds the `href`. `{slug}` (falls back to the id), `{id}` and any field name work; values are URL-encoded. Only `http(s)` and relative URLs are set. |
| `<template data-each="name">` | Repeats for each item of a `list` field or a multiple image / reference field. Inside, names refer to that item (nesting works). `data-field="."` is the item itself, e.g. `<img data-field=".">` for an image gallery. |

Names can also be `id`, `slug`, `status`, `publishedAt`, `createdAt` and `updatedAt`. Inside a media value, `brochure.filename` and `brochure.mimeType` are text, and `brochure.size` prints a readable size (`1.2 MB`; the byte count stays in the API), e.g. `<a data-field="brochure"><span data-field="brochure.filename"></span> (<span data-field="brochure.size"></span>)</a>`. Writing through a reference field, like `author.name`, makes the script add `expand=author` automatically. Only reference fields directly on the entry can be expanded; a reference inside a `list`, or two steps away, comes out empty with a console warning.

Copies go into `<ul class="fcms-items">` when the template's content is an `<li>`, otherwise into `<div class="fcms-items">`; put grid or other layout rules on `.fcms-items`. With a template, the element's `data-fields` and `data-href` are not used; "load more", `data-filter`, `data-empty` and `data-document-title` work as usual. Values always go in as text, so HTML inside your data is shown as-is and never interpreted.

#### Date formats

`data-date-format` shapes the text of a date. Put it on a `<time data-field>` in a template, on the list or article element (this also covers the built-in markup), or on `<html>` for the whole site; the nearest one wins: the `<time>`, then the element, then `<html>`. An empty value counts as not set. A list nested inside an article template takes its own `data-date-format` or `<html>`'s, not the article's (as with `data-locale` and `data-time-zone`). In the built-in markup the format applies to the dates femtocms keeps (`publishedAt`, `createdAt`, `updatedAt`, `unpublishAt`); a datetime field of your own listed in `data-fields` is shown as its stored text, so use a template with `<time data-field="…">` to format it.

| Token | Gives |
|---|---|
| `yyyy` | Year: `2026` |
| `MM` / `M` | Month: `01`–`12` / `1`–`12` |
| `dd` / `d` | Day: `01`–`31` / `1`–`31` |
| `HH` / `H` | Hour, 24-hour clock: `00`–`23` / `0`–`23` |
| `mm` | Minute: `00`–`59` |
| `E` | Weekday, short, in the locale: `土` for `ja`, `Sat` for `en` |

Every other character is kept as it is, so `yyyy.MM.dd` gives `2026.11.01` and `M月d日（E）` gives `11月1日（日）`. Tokens are case-sensitive and only the ones above are recognized: moment-style `YYYY`, `DD` and `ss` are not tokens, so `YYYY-MM-DD` prints `YYYY-11-DD`. A letter that is a token is always replaced (there is no quoting), so put words outside the `<time>`. Values are in the zone of [`data-time-zone`](#embed) (UTC on a server render without it), and `datetime` stays the stored ISO value. Without `data-date-format`, dates are exactly as before: the locale's default numeric date. The server renderers format dates the same way.

```html
<html lang="ja" data-time-zone="Asia/Tokyo" data-date-format="yyyy.MM.dd">
…
<template>
  <time data-field="publishedAt" data-date-format="M月d日（E） HH:mm"></time>
</template>
```

#### Number formats

`data-number-format` shapes the text of a number. It goes in the same places as `data-date-format`, with the same rule: on the element with `data-field` in a template, on the list or article element (this also covers the built-in markup), or on `<html>` for the whole site; the nearest one wins, and an empty value counts as not set. A list nested inside an article template takes its own `data-number-format` or `<html>`'s, not the article's (as with `data-date-format`). The locale is the one dates use (`data-locale`, else `<html lang>`).

Put the format on the price's own element (`<span data-field="price" data-number-format="currency:JPY">`). A format on the list, the article or `<html>` applies to every number shown there, a year or a stock count too, and a field cannot switch it off (an empty value falls back to the outer format). Use that placement only when every number there should look the same; with the built-in markup, which has no per-field element, it is the only placement.

| Value | Gives (for `9570`) |
|---|---|
| `number` | Digits grouped by the locale: `9,570` for `en` and `ja`, `9.570` for `de` |
| `currency:<code>` | The amount in that currency ([ISO 4217](https://en.wikipedia.org/wiki/ISO_4217) code): `currency:JPY` gives `￥9,570` for `ja`, `currency:USD` gives `$9,570.00` for `en-US` |

The text is what the runtime's `Intl.NumberFormat` gives for the locale, fractions included (`number` keeps up to three decimals, a currency its usual ones). Only a value stored as a number and filled as text by `data-field` changes: a string of digits, a list of numbers, a file's size, `{placeholders}` in `data-href`, `data-if` and `data-class` stay as they are (to format each number of a list, use `<template data-each="sizes"><span data-field="." data-number-format="number"></span></template>`). Where no `data-number-format` applies, numbers are shown as stored, so a year or a product code is formatted only when a format applies to it. Any other value (`bytes`, `currency` without a code, a code the runtime rejects) is ignored with a console warning and the number is shown as stored. The code is not checked against a list: the runtime accepts any three letters, so `currency:YEN` prints `YEN 9,570.00`; check the code. With a locale set (`<html lang>` or `data-locale`), the server renderers format numbers the same way as the browser; without one, each runtime uses its own default locale (`deploy --site` and PHP hosting `en-US`, `femtocms/render` the Node process's, a browser the visitor's), so set `lang`. For another style of price, use `number` and write the sign or unit around it yourself: `¥<span data-field="price" data-number-format="number"></span>` gives `¥9,570` (half-width yen sign), `<span data-field="price" data-number-format="number"></span>円` gives `9,570円`.

```html
<html lang="ja">
…
<template>
  <span data-field="price" data-number-format="currency:JPY"></span>
  <span data-field="stock"></span>
</template>
```

#### Lists inside an article: previous, next and related entries

A list embed placed in an article page's `<template>` is rendered after the article, and its `data-filter` values may use the article's values as `{name}` (the same names as `data-href`, dotted paths into expanded references included):

```html
<div data-femtocms-entry="news">
  <template>
    <h1 data-field="title"></h1>
    <div data-field="body"></div>
    <nav>
      <div data-femtocms="news" data-limit="1" data-sort="-publishedAt" data-filter="publishedAt[lt]={publishedAt}">
        <template><a data-href="/news/{slug}">← <span data-field="title"></span></a></template>
      </div>
      <div data-femtocms="news" data-limit="1" data-sort="publishedAt" data-filter="publishedAt[gt]={publishedAt}">
        <template><a data-href="/news/{slug}"><span data-field="title"></span> →</a></template>
      </div>
    </nav>
    <div data-femtocms="news" data-limit="3" data-filter="category={category}&slug[ne]={slug}"></div>
  </template>
</div>
```

- The value goes in as one filter value, whatever it contains (`&` and `=` included). A list of values is joined with `,`, for `in`.
- When a value is missing (no category, or a draft preview with no `publishedAt`), that list shows its empty state and asks for nothing; it never falls back to all entries.
- `{slug}` here is the slug only (unlike `data-href`, it does not fall back to the id), so in an article without a slug a list filtered by `slug[ne]={slug}` shows its empty state.
- A dotted placeholder such as `author={author.id}` expands that reference for the article automatically, as in `data-href`.
- A list with `{…}` in `data-filter` that is not inside an article template shows its empty state, with a console warning (`femtocms check` warns too).
- Placeholders work in the values only, not in the field names, `data-sort` or `data-limit`.
- Previous / next by `publishedAt[lt]` / `[gt]` skips entries with exactly the same publish time.
- The server renderers (`deploy --site`, `femtocms php`, `femtocms/render`) render these lists too, and "load more" on them keeps the article's values.

Structured data for search engines needs no femtocms feature: write microdata in the template, e.g. `<article itemscope itemtype="https://schema.org/Article">` with `itemprop="headline"` on the title and `itemprop="datePublished"` on the date.

#### Loading, empty and error states

Anything you put inside the element besides the template (say `<p>Loading…</p>`) shows until the content arrives. `data-empty` is the message shown when a list has no entries or an entry is not found. When loading fails, the element is left as it was and the error goes to the console.

## Serving your site

`femtocms deploy --site <dir>` uploads a folder of HTML, CSS, images and scripts as the Worker's static files, so the CMS and the site live at one address. Pages with embeds are rendered by the Worker before they are sent: search engines, AI crawlers and link previews see the content, and visitors see it without waiting for `embed.js`.

- **Opt-in.** Without `--site`, nothing changes. The folder is remembered in `.femtocms/`, so later `deploy` and `upgrade` (run from the same project) keep the site; `--site none` takes it down. `femtocms dev --site <dir>` serves the same folder locally, rendered the same way.
- **A deploy never takes a served site down by accident.** Production's database records that a site is attached (a `site_attached` setting, written when a deploy attaches a site and removed by `--site none`). When it does and `deploy` or `upgrade` has no folder (not given, not remembered, or the remembered folder is missing), it stops before the migrations and the Worker deploy and asks for `--site <dir>` or `--site none`. The record is read with `cf`, so this works from any machine, with or without a saved profile, and whether or not the Worker answers.
- **Paths femtocms keeps:** `/api`, `/api/*`, `/mcp`, `/mcp/*`, `/media/*`, `/feed/*`, `/embed.js`, `/preview/*`, `/oauth/*`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` and below. Everything else belongs to the site, `/` included. A site file served at a kept path (`embed.js`, `api/…`, `api.html`) stops the deploy, naming the file.
- **What is published.** Every file in the folder except dotfiles and dot-folders (`.env`, `.git`, `.DS_Store`) and the [PHP hosting](#php-hosting) files at the top (`femtocms.php`, `femtocms-config.php`, `femtocms-cache/`); `.well-known/` at the top is published. URLs are clean (`/news.html` redirects to `/news`, `/blog/` serves `blog/index.html`), and an unknown path gets the site's own `404.html` with status 404.
- **What is rendered.** HTML pages whose text contains `data-femtocms`: every `data-femtocms` and `data-femtocms-entry` element is filled exactly as `embed.js` would fill it, with the data the public API shows (published entries of public collections, the same defaults, filters and `expand`). Other files, and HTML without embeds, are served as they are, without running the Worker where possible. If rendering fails (an unknown collection, a database error), the page is served as it is and `embed.js` renders it in the browser.
- **Keep the `embed.js` script tag.** It renders what the server did not, and runs "Load more" on server-rendered lists.

### Article pages

- **Query style** works as it does with `embed.js`: `news.html?slug=spring-sale` (served at `/news?slug=spring-sale`) renders `news.html` with that entry.
- **Path style** uses the collection's [`href`](#collections). At each `deploy` (and `dev --site` start), femtocms reads the site's HTML for `data-femtocms-entry="<collection>"` elements without a fixed `data-slug`. For each `list` collection whose `href` path holds exactly one `{slug}` or `{id}`, that path becomes a route to the page holding the embed: with `href` `https://example.com/news/{slug}` and the embed in `news.html`, `/news/spring-sale` renders `news.html` with the key `spring-sale` (`{slug}` also accepts an entry's id). The route matches on any host, so workers.dev and custom domains both work; the canonical URL names the host of `href` (below). Other embeds on the page render as usual.
  - A real file wins: `/news/about` serves `news/about.html` when it exists.
  - An entry that does not exist (or is not published) gives status 404 with the page in its empty state (`data-empty`).
  - The article page itself is the template of these URLs: at its own path with no key (`/news`, or `/_article/news` for `_article/news.html`), it gives status 404 in its empty state when no other embed on it renders, so it never stands as an empty page of its own. The home page (`/`, an `index.html` holding the article embed) always keeps status 200.
  - `deploy` stops when two pages hold an entry embed for one routed collection, or two collections' paths overlap, naming the files. A collection without such an `href` gets no route and keeps working with `?slug=`. It warns (and goes on) when a routed collection's `href` points at this machine (`127.0.0.1`, `localhost` or `::1`), since canonical URLs name that host.
  - The route table is built at deploy: after changing the path of a collection's `href` or moving the article embed to another page, run `deploy` (or `upgrade`) again. Changing only the host needs no deploy.
- **Head tags.** On a page that showed an entry by key (from the path or `?slug=`), the Worker adds what the page does not have yet: `<link rel="canonical">` (the path-style URL on the host of `href` when the collection has a route, so the workers.dev address and the custom domain name one URL; the host is read from `href` when the page renders, like the sitemap and feeds; else the page with `?slug=` as its only query, so tracking parameters do not make new URLs), `og:title`, `og:type` (`article`), `og:url`, `og:image` (the first image; a file that is not an image never counts), and `og:description` with `<meta name="description">` (a `description` text field when the collection has one, else about 120 characters of the first Markdown field as plain text). The `<title>` follows `data-document-title`.
- **Previews.** `?preview=<token>` renders the draft on the real page, with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex`.
- **Dates** are formatted in UTC on the server unless the element or `<html>` has [`data-time-zone`](#embed). [`data-date-format`](#date-formats) and [`data-number-format`](#number-formats) work as in the browser.
- **`dev --site`.** Edited files show at once; restart `dev` after adding a file, adding a page with an article embed, or changing a collection's `href`. Problems a deploy would stop on are printed as `Site: …` and the rest is served.

### Use the renderer in your own project

To render embeds in your own server (an Astro project, your own Worker), import `femtocms/render`. It reads a femtocms site's public REST API, the same requests `embed.js` makes, and writes the markup `embed.js` would write. Nothing is added to your project unless you import it (it is one file of about 500 KB, 165 KB gzipped, with its HTML parser bundled).

```ts
// Astro: src/middleware.ts
import { defineMiddleware } from "astro:middleware";
import { renderResponse } from "femtocms/render";

export const onRequest = defineMiddleware(async (context, next) =>
  renderResponse(await next(), { base: "https://cms.example.com", url: context.url }),
);
```

```js
// A Worker with static assets
import { renderResponse } from "femtocms/render";

export default {
  async fetch(request, env) {
    return renderResponse(await env.ASSETS.fetch(request), { base: "https://cms.example.com", url: request.url });
  },
};
```

- `renderResponse(response, options)` renders an HTML response with embeds and returns a new one; anything else comes back as it was. A missing article becomes a 404, a failed render returns the page unrendered (and logs the error), and `?preview=` in `url` makes the response `private, no-store` and `noindex`.
- `renderHtml(html, options)` returns `{ html, rendered, article, notFound }` for a string.
- Options: `base` (the femtocms site), `url` (the page's URL: its `?slug=` and `?preview=` are read), `route: { collection, key }` (a path-style article page in your own router, such as Astro's `[slug]`), `timeZone` (default UTC), `fetch`.
- It adds head tags as above (canonical: the page URL with `?slug=` as its only query). It does not cache: put the response behind your own cache (the Cache API, a CDN). The rendered response keeps the `Cache-Control` of the response you pass in and drops its `ETag` (the file's validator does not describe the rendered page). A Worker that keeps rendered pages should keep them briefly: set `Cache-Control: public, max-age=60` on the rendered page before `caches.default.put` (the femtocms Worker keeps its own rendered pages 60 seconds per URL), so a changed entry, or new CSS and scripts after a deploy, show within a minute. The HTML from the assets binding comes with `public, max-age=0, must-revalidate` (measured on workers.dev), which the rendered page keeps unless you set your own. When you have a value that changes with the content, you can key the cache on it instead. Never keep a rendered page for long under a key that does not change when entries change, such as the URL alone or the URL with the file's `ETag`: visitors would see the old content until it expires. Cache only `GET` requests, and never a page with `?preview=` (it is `private, no-store`).

  On an Astro page that is prerendered, the middleware runs at build time, so the content changes with the next build (see [Rebuild webhook](#rebuild-webhook)).

### PHP hosting

On a PHP host (Apache with `.htaccess`, such as a rental server), `femtocms php --out <dir>` makes the same folder arrive rendered. PHP does not render anything: `femtocms.php` sends each HTML page to the Worker (`POST /api/render`), keeps the answer for 60 seconds, and serves it like a static file.

```sh
npx femtocms php --out site               # the folder is the web root (https://example.com/)
npx femtocms php --out site --base /lp/   # the folder is served at https://example.com/lp/
```

It scans the folder the way `deploy --site` does and writes:

| File | Written | What |
|---|---|---|
| `femtocms.php` | Every run (it is femtocms's) | About 180 lines, PHP 7.4+, curl or `allow_url_fopen`, no Composer. A `femtocms.php` without femtocms's first line is yours: the command stops and changes nothing. |
| `femtocms-config.php` | Only when missing | `return ['url' => …, 'key' => …];`, optionally `'root'` (the folder with the pages) and `'cache'`. The key belongs to the reader user `site-render` (added if needed) and is labeled `femtocms.php`; the command prints its id, so `femtocms keys revoke <id>` removes it. Keep the file private. When the folder is the web root itself, you can keep the key outside the web root: move the file one level up (above the public folder), and `femtocms.php` looks there first. In a subfolder (`--base /lp/`), one level up is still inside the web root, so the file stays beside `femtocms.php`, denied by the folder's `.htaccess`, and `femtocms.php` does not look above it. |
| `.htaccess` | Only when missing | Sets `RewriteBase` to `--base`, denies `femtocms-config.php` and any `.femtocms/` folder, sends `*.html` files, `/` and folder indexes through `femtocms.php`, and maps each path-style [article URL](#article-pages) (`RewriteRule ^news/([^/]+)$ femtocms.php?page=news.html&collection=news&key=$1 [B,L]`). A real file or folder wins; other files are never touched. When the folder already has a `.htaccess`, it is kept: the rules go to `.htaccess.femtocms` and are printed for you to merge. |
| `femtocms-cache/.htaccess` | Only when missing | `Require all denied`. PHP must be able to write to `femtocms-cache/`. |

Upload the folder to the place it is served at (the host's public folder, or `public_html/lp/` for `--base /lp/`), but never its `.femtocms/` folder: that is the local site of `femtocms dev`, with the owner key (the `.htaccess` denies it, and the command warns when it is there). Then check a page: `curl -s https://<your-domain>/lp/ | grep data-femtocms-rendered`. `deploy --site` with the same folder leaves out `femtocms.php`, `femtocms-config.php` and `femtocms-cache/`; keep `femtocms-config.php` out of git too. Run the command again (and upload `femtocms.php` and the rules again) after adding pages or changing a collection's `href`.

- **In a subfolder beside an existing site** (WordPress or another site at the root): pass `--base`, the URL path the folder is served at. Every rule lives in the folder's own `.htaccess` and is relative to it (href path `/lp/news/{slug}` becomes `^news/([^/]+)$`), so the root's `.htaccess` needs no change. mod_rewrite applies the rules of the deepest folder's `.htaccess` and does not inherit the parent's (unless the parent sets `RewriteOptions Inherit` or `InheritDown`), so WordPress's catch-all rule never sees `/lp/` requests: files and pages there are served by the folder's rules, and a missing path under `/lp/` is Apache's 404, not WordPress's. Every routed collection's `href` path must be under `--base`; otherwise the command stops and names it.
- **Cache.** One file per page URL (scheme, host, path and `?slug=`; other parameters such as `fbclid` are ignored) and version of the page file, fresh for 60 seconds; the response has `Cache-Control: public, max-age=60` and a weak ETag (304 when it matches). A 404 is not kept. About one miss in a hundred deletes cache files unused for a day.
- **When the Worker cannot be reached** (3 seconds to connect, 10 to answer) or cannot render, the last rendered copy is served, else the page as it is, and `embed.js` renders it in the browser; either is kept another 60 seconds, so visitors do not wait for the Worker on every request. The failure is written to PHP's error log. Keep the `embed.js` script tag.
- **Pages without embeds** go out as they are, as Apache would send them: no charset added, `Last-Modified`, and 304 for a matching `If-Modified-Since`. Rendered pages are UTF-8. A missing article is a 404 page in its empty state, as with `deploy --site`.
- **Previews.** `?preview=<token>` is rendered on every request, never cached, with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex`.
- **Safety.** `femtocms.php` serves only `.html` files inside the root, never dotfiles or paths with `..`, and only through `.htaccess` (a request that names `femtocms.php` in its path, however encoded, is 404), so a folder you protect with its own `.htaccess` stays protected. The visitor's query never reaches `?page=`.

## Feeds

Every public `list` collection has an RSS 2.0 feed at `https://<your-site>/feed/<collection>`, with no key. It lists the 20 newest entries the public can see (published, publication time reached, not expired), newest first. A private, `single`, trashed or unknown collection answers 404.

- Item title: the `title` field when it has a value, else the first `text` field with a value, else the slug, else the id.
- Item description: the HTML of the first `markdown` field, as the API renders it; left out when the collection has none.
- Item link: the collection's [`href`](#collections) with the entry's values filled in; left out when `href` is not set. Set `href` so feed readers can open the article on your site.
- The channel link is the origin of `href` (else the femtocms site), and `pubDate` is `publishedAt`.
- Same caching as public API reads (`public, max-age=60`, `ETag`).

Let feed readers find it from your page's `<head>`:

```html
<link rel="alternate" type="application/rss+xml" title="News" href="https://<your-site>/feed/news">
```

### Sitemap

`https://<your-site>/feed/sitemap.xml` lists every entry the public can see in a public `list` collection with an [`href`](#collections), one `<url>` each with the page address (`href` with the entry's values) and `<lastmod>` (`updatedAt`). No key, the same caching as the feeds. Collections go in name order, entries newest first, at most 50,000 URLs. A site with no such entry answers an empty, valid sitemap.

It does not list your own static pages: name them in your own sitemap file. Point search engines at both from your website's `robots.txt` (a sitemap on another host is accepted when `robots.txt` names it):

```
Sitemap: https://example.com/sitemap.xml
Sitemap: https://<your-site>/feed/sitemap.xml
```

## Rebuild webhook

A static site (Astro, Eleventy, a Next.js export, built on Cloudflare Pages, Netlify or Vercel) can rebuild itself when the public content changes. Give your production site the static site's deploy hook URL:

```sh
npx femtocms webhook https://api.netlify.com/build_hooks/<id>   # set (admin only)
npx femtocms webhook                                            # show it, with the last delivery and attempt
npx femtocms webhook --clear                                    # remove it
```

Setting it takes two steps, and the CLI does both. It stores the URL (the site checks it), then registers a minute Cron Trigger on the production Worker with `cf workers triggers deploy`. If Cloudflare refuses the trigger (for example because the account has no Cron Trigger left, see below), the CLI removes the URL again and prints cf's error. `PUT /api/webhook` on its own stores the URL but registers no trigger, so nothing calls the webhook until a `femtocms webhook <url>`, `deploy` or `upgrade` adds it. Run the command from the project folder linked to production, or with `--profile <name>`: a profile saved with `login` (or `FEMTOCMS_URL`) has no Cloudflare details, so it can only show or clear the webhook. The local site refuses the command, because `femtocms dev` runs no cron.

Every minute the production site compares what the public can see (published entries of public collections, within their publication window, and the collections themselves) with what it last reported. The minute check first reads a small change signature from indexes (tens of rows, however many entries there are): the newest update time, the collections, a counter that trashing and restoring move, and whether a publication or `unpublishAt` time has arrived since the last check. Only when that moved does it compute the exact comparison, which reads every public entry; it sends nothing when only a draft changed. When what the public sees changed, it sends one `POST` to the URL with `Content-Type: application/json`, `User-Agent: femtocms/<version>` and the body `{ "site": "<site name>", "event": "content_changed", "at": "<iso time>" }`. So publishing, unpublishing, editing a published entry, trashing or restoring, a scheduled publication time arriving and an `unpublishAt` passing all trigger it, and a burst of edits in the same minute gives a single call. Setting the URL does not send anything by itself.

- The URL must be `https://`, at most 500 characters. Cloudflare Pages, Netlify and Vercel deploy hooks are plain URLs that accept a POST, so they work as they are. GitHub Actions needs a token in a header, which femtocms does not send; a small relay of your own can bridge it.
- A failed delivery (a non-2xx answer, a network error or no answer within 10 seconds) is retried the next minute. After 3 failures in a row femtocms gives up on that change and keeps the error visible in `femtocms webhook` until a later delivery succeeds. `femtocms webhook` (and `GET /api/webhook`) shows `lastSentAt`, the last successful delivery ("never" until one succeeds), and `lastAttemptAt`, the last delivery tried, with its HTTP status (`lastStatus`) and error (`lastError`). Setting or clearing the webhook starts this record over.
- Changes to media alone (alt text) are not detected.
- It runs only in production. Admin only, not available over MCP, and not part of an export.
- **Cron Trigger slot.** A site with no webhook uses no Cron Trigger. A site with one uses one; Cloudflare allows 5 Cron Triggers per account on Workers Free and 1,000 on Workers Paid. `deploy` and `upgrade` keep the trigger while a webhook is set (a first deploy never adds one).
- **Clearing.** `femtocms webhook --clear` removes the URL, then replaces the minute schedule with a yearly one (`0 0 1 1 *`), because cf cannot remove a Cron Trigger. That run finds no URL and returns: it calls nothing and writes nothing. The trigger still uses its slot until you delete it in the Cloudflare dashboard (Workers & Pages, the Worker, Triggers, delete). If the cf step fails, the URL stays removed and the minute schedule may still be registered, which is harmless for the same reason. Through a profile without Cloudflare details, only the URL is removed. Later `deploy` and `upgrade` runs leave the yearly schedule as it is and never add one to a site without a webhook.
- **D1 reads.** Without a webhook the minute check reads one small setting. With one, a minute in which nothing changed reads the change signature only: tens of rows (a few per collection), so about 1,440 × a few tens of rows a day however many entries the site has. The exact comparison (a read of every public entry plus the collections) runs in a minute after something changed, and in about the next two minutes as well, because a save that commits late is still seen. Workers Free allows 5 million D1 rows read a day (Workers Paid bills them).

## Caching

- Public reads get `Cache-Control: public, max-age=60` and an `ETag` (so conditional requests return 304). With only a few entries, reading D1 on every request is fast enough.
- Requests with a key, and entry reads with `?preview=`, are `private, no-store`. A list or single read with `?preview=` from a caller without a key ignores the token and returns public content, so it gets the public headers above.
- Feeds (`/feed/...`) get the same public headers and `ETag`.
- Site pages rendered by the Worker (see [Serving your site](#serving-your-site)) get `Cache-Control: public, max-age=60`, and the rendered page is kept for 60 seconds per URL (query included) with the Cache API, so most views do not render again; a changed entry shows within a minute. A page with `?preview=` is `private, no-store` and never kept. HTML without embeds goes out as the file is, with the static assets' own `public, max-age=0, must-revalidate`. Measured on workers.dev, no HTML response reaches the browser with an `ETag`, static or rendered (the Worker sets a weak one on rendered pages, and it does not arrive), so pages there are never answered with 304. Other files that go out as they are (CSS, scripts, images) keep their strong `ETag`, and the Worker answers conditional requests for them with 304. Custom domains were not measured.
- Media files (`/media/<id>/<name>?v=<n>`) are `public, max-age=31536000, immutable`; the bare `/media/<id>/<name>` is `public, max-age=60` and always the newest version. Both have an `ETag` and answer ranges, see [Media and files](#media-and-files). `embed.js` is cached for 5 minutes.
- CORS for `/api/*` and `/media/*` allows every origin: keys are bearer tokens, not cookies.

## Export and import

```sh
npx femtocms export --out ./backup          # data.json + media/ (the files)
npx femtocms import ./backup                # into an empty site only
```

`data.json` (`format: "femtocms-export"`, `version: 1`) holds:

- `collections` (with `href` when set), `entries` (with `unpublishAt`) and `media` (info; the files are in `media/`). Entry and media ids are preserved, so references and image URLs keep working in the new deployment. Each entry carries `createdBy` and `updatedBy` (user ids) and `reviewRequested`, so ownership and pending reviews survive. Entry data is cleaned so it always imports: a value that does not pass its field's current definition (after a `pattern`, `maxLength`, `min`, `max` or `options` change, say) or that points at something not in the export is left out.
- `dropped`: the values left out because they fail the current definition, each as `{ collection, entry, path, message }` (for example `data.code`, `does not match the pattern`). A `unique` value that an older entry already holds is left out of the newer entry too (`already used by another entry (<id>)`). `export` and `deploy` print them as a warning. A reference whose target is now in another collection is listed; references to things not in the export (trashed or deleted) are not: reads already show them as null. Import ignores this list.
- `users`: `id`, `name`, `role`, `createdAt`, `removedAt`.
- `keys`: `id`, `userId`, `hash`, `prefix`, `label`, `createdAt`, `revokedAt`. Never a key itself, and not `lastUsedAt`. The exported keys, including the owner's MCP key, keep working on the site you import into. An export of the local site (`--local`, a folder not deployed yet, or the local site's URL and key given another way) leaves out the local owner key, the one `dev` prints, and says so (`--json`: `leftOutLocalOwnerKey: true`): it must not work in production. Only the owner can import keys of the owner (`userId` `u_owner`); for another admin such a key is an issue and the import is refused.
- Not revisions, and not the rebuild webhook (site settings stay with each site).

**Keep the export private.** Key hashes cannot be reversed into keys, but anyone who imports the file into a site they control makes all of those keys valid on that site, and the file lists every user's name and role. `export` prints this notice too, and writes `data.json` readable only by you (0600).

`import` works only into an empty site: no collections, no media and nothing in the trash. A site that has any of them refuses the import and writes nothing. To load a backup into such a site, run `femtocms dev --reset` (local) or `destroy` and deploy again (production) first. Users and keys may already exist, because every new site has its owner. A file with nothing to write (no collections, entries, media, users or keys) is refused with `validation_failed`.

- Users are matched by id; name, role and `removedAt` come from the file. The owner (`u_owner`) always stays an admin and is never removed, whatever the file says. A name that belongs to a different id on the target is a validation error that names both.
- Keys are inserted by id and hash. A key whose id or hash already exists is skipped, so a key never changes owner. A key whose user is neither in the file nor on the site is a validation error.
- Entries keep `createdBy` and `updatedBy` from the file, and a missing one is null. `users` and `keys` must be present (every export has them), so a file from 0.3.x is refused.

`import` first uploads the files in `media/` (`PUT /api/media/<id>`, a raw body with `Content-Length`, streamed into R2 with no size limit of its own, admin only and only while the site is empty; a file over 64 MiB goes up in parts through an upload session started with `importId`) and then sends `data.json`, which the server validates as a whole before writing anything to D1. Media files come only from the export's `media/` folder (or files already uploaded): the server never fetches a `url`, and `url` in `data.json` is not used by import. A media record without an uploaded file fails the import, naming its id and file name. If the import fails, the server deletes the uploaded files again; running the import again sends them again. The PUT answers `{ id }` and writes no database row.

`deploy` uses the same export and import for its first transfer from the local site to an empty production, so a teammate's key made locally works in production too. It leaves out the local owner key (the one `dev` prints), so that key never works in production; production's owner key is the one `deploy` prints. A Worker deployed a moment ago may not answer everywhere yet, so for up to a minute the transfer sends a media upload again while it gets the platform's own 404 page or no connection, and the import again only on that 404 page (a lost connection there may hide an import that went through); a 404 from femtocms itself is a real answer. If the transfer still fails, `deploy` looks at production again: still empty means nothing was moved, so run `deploy` again; content there means the import most likely went through and only its answer was lost, so run `deploy` again to finish (it moves nothing and prints the summary), and only if entries are missing (check with `femtocms entries list <collection>`) run `destroy`, then `deploy` again; if production cannot be read, it may hold part of the content, and `deploy` says to run `destroy`, then `deploy` again.

### Moving a site to another Cloudflare account

There is no command for this: export, a local site and `deploy` do it.

1. Restore anything in the trash you want to keep (`femtocms --profile <old> trash list`, `trash restore <id>`): the export leaves the trash out. Revoke keys that should not move (`femtocms --profile <old> keys revoke <id>`), for example when the site goes to someone else's account. Then `femtocms --profile <old> export --out <folder>` exports the old production; keep the folder private and out of git. From here on change nothing on the old site, and tell teammates: anything saved there after the export does not move (or export again just before step 3).
2. In a new, empty folder that is not inside a femtocms project (commands look for `.femtocms/` in the parent folders too), run `femtocms dev`. It keeps running, so run the import from another terminal (or start `dev` in the background): `femtocms --local import <folder>`. Check the content on the local site.
3. In that folder, `femtocms deploy --account <new-account-id> --name <new-name>` (add `--site <dir>` if the Worker serves a site folder) creates the new production and moves the local content into it. Pick a name that has no saved profile on this machine: `deploy` saves the new connection under that name, and would replace the old site's profile, which `destroy` needs.
4. Point everything at the new URL (below) and check the new site, for example that `femtocms entries list <collection>` gives the same entries with `--profile <old>` and `--profile <new-name>`. Then run `femtocms --profile <old> destroy` from the old project folder, if there is one: `destroy` unlinks the folder it runs in (elsewhere, that folder stays linked to a site that no longer exists). Without a terminal, pass `--confirm <old-worker-name>`. Your `cf` login must reach the old account.

Afterwards, work from the new folder, or pass `--profile <new-name>` in the old one. Do not run `deploy` in the old folder: it is no longer linked to a production, so it would create another site.

This order is the one the commands allow: `deploy` needs a local site and moves its content only into an empty production, and `import` works only into an empty site, so the content goes into the new local site first, where you can check it before anything is created on the new account.

- **Carried over:** collections, entries, media and their ids (references and image fields keep working), former slugs, users, and their keys, the old owner's keys included. Not carried over: keys that OAuth connectors (claude.ai, ChatGPT) received, which stay with the site that issued them, and the local owner key that `dev` printed in the new folder. `deploy` also prints a new owner key for the new site.
- **Not carried over:** the trash, revisions (each entry's history starts afresh) and the rebuild webhook (set it again with `femtocms webhook <url>`).
- **The URL changes:** the workers.dev address belongs to the account. Change the `embed.js` script `src` (and `window.FEMTOCMS_BASE` where a page sets it), each collection's `href` when it names the old host (`femtocms collections update <name>`: canonical links, feeds and the sitemap use it; run `deploy` again if its path changed and the Worker serves a site), `url` in `femtocms-config.php` (its key carries over), the site URL of your own `femtocms/render` project, MCP connectors (connect claude.ai and ChatGPT again; `claude mcp add` with the new URL), and profiles saved on other machines (`femtocms login`). Links to the old URL written inside entries are not rewritten. A custom domain can follow only if its zone is in the new account: add it to the new Worker (see [Custom domain](#cloudflare-login-and-the-tools-femtocms-uses)).

## Upgrade

```sh
npx femtocms@latest upgrade
```

Checks the production database's schema version, applies any new database migrations, then deploys the Worker bundled with that version of the package to your account, using `cf`. While the site has a [rebuild webhook](#rebuild-webhook), the deploy keeps its minute Cron Trigger. femtocms does not manage a custom domain and leaves it in place; to add one, see [Custom domain](#cloudflare-login-and-the-tools-femtocms-uses). It detects the account's [Workers plan](#workers-plan) again (`--plan free|paid` sets it instead).

**Right after the upload.** For up to about a minute after `cf` uploads a Worker, a request can reach an edge that does not run it yet (the platform's 404 page, error 1042, no connection, or the Worker that ran before). So `upgrade` and `deploy` then ask `GET /api` every 2 seconds until it answers the version just deployed, for up to a minute (`Waiting for the new Worker to answer at <url>`), before the steps that talk to the site: the image field check, the owner key check, and `deploy`'s first transfer. The minute is measured by the clock, slow requests included. If the new version does not answer within it, they say so in one line with the last answer they got (`last answer: version 0.19.2`, `HTTP 500, not JSON`, `no connection (…)`) and go on; those steps keep their own error handling.

**What else to change.** Some releases need something changed outside the Worker: a script, a page, your own renderer. Before migrating, `upgrade` reads the version production runs (`GET /api`), and after `Updated: <url>` it prints the `### Action needed` notes of the CHANGELOG for every release after that version, up to the one it deployed:

```
Action needed (production ran 0.17.1, now 0.19.0):
  0.18.0  Bare URLs and e-mail addresses in Markdown are no longer links. …
  0.19.0  Markdown fields no longer come as HTML unless asked. …
  0.19.0  If your own Worker renders pages with `femtocms/render`, upgrade it together with the Worker. … [femtocms/render]
A site that uses femtocms/render (your own Worker or Astro project) must be upgraded too: npm install femtocms@0.19.0 there, then deploy it.
```

- Nothing is printed when no release in between has notes (running `upgrade` again prints nothing). When production's version cannot be read, every note from 0.18.0 on is printed, under a line that says so. A production older than 0.18.0 also gets a line pointing at the CHANGELOG, where earlier releases list what to change.
- **`femtocms/render`.** A note marked `[femtocms/render]` means a site that renders pages with `femtocms/render` in its own Worker or Astro project must install the same version there (`npm install femtocms@<version>`) and deploy it; `upgrade` cannot reach that project.
- **PHP hosting.** When a note concerns `femtocms php`, `upgrade` says to run `femtocms php --out <dir>` again with the new version, merge `.htaccess.femtocms` into your `.htaccess`, and upload `femtocms.php` and `.htaccess`.
- `deploy` prints the same notes when it replaces the Worker of an existing production that answered with its version; a first deploy prints none.
- The notes are advice: reading or printing them never fails the command. They also ship in the package as `cli/assets/upgrade-notes.json`, for other tools.
- `upgrade --json` prints `{ url, plan, from, to, actionNeeded }`: `plan` is the Workers plan it deployed with, `from` the version production ran (or `null`), `to` the version deployed, and `actionNeeded` the notes printed, as `{ version, text, render, php }` (`[]` when none). The text lines go to stderr.

## Schema version

The database records its schema version in `settings.schema_version` (this release: `9`). D1 remembers applied migrations by file name, so a database made by an older femtocms would never get the new tables. `dev`, `deploy` and `upgrade` therefore read the version before they change anything:

- a new database, or a database at the current version: they continue;
- a database at version `3`, `4`, `5`, `6`, `7` or `8` (made by femtocms 0.6.x to 0.16.x): they apply the newer migrations in place (version 4 added `unpublishAt` and `href`, version 5 the former slugs table, version 6 file versions and upload sessions, version 7 the MD5 of each media version, version 8 the indexes behind lists, the rebuild webhook check, the trash and the media list, version 9 the manager role: the users table is rebuilt once, one row per user, and every key keeps working) and continue; the content stays as it is. `dev`, `deploy` and `upgrade` also create the [unique indexes](#fields) the collections need;
- a database at a newer integer version than this femtocms knows: they stop, change nothing, and say to update femtocms (for example `npx femtocms@latest`);
- anything else (femtocms 0.5.x and older): they stop, change nothing, and print a short message that says to move the content with an export and an import.

**Applying version 8 writes rows once.** Creating the new indexes writes about 3 D1 rows per entry (one more for each entry with an `unpublishAt` or in the trash) and 1 per media file (one more per trashed media file). `upgrade` and `deploy` estimate this before they change anything and warn above 50,000 rows (half of what Workers Free allows a day). If D1 refuses the migration on a large site, run the command again after 00:00 UTC. Above 100,000 rows (a whole Workers Free day) the warning says instead that the one-time index build may not fit in one Workers Free day at all: Workers Paid has no daily limit (rows beyond the included amount are billed). Afterwards a saved entry writes about two more index rows.

If an older femtocms (0.4.x, for example) says this site must be rebuilt, update femtocms instead: do not follow its steps. Only an older database is rebuilt, never one that a newer femtocms made.

`deploy` checks the local database before it creates anything on Cloudflare, then production before it applies migrations there. `export` and `destroy` still work against an older site, because they use only HTTP and `cf`.

**Moving content from an older site.** The content (collections, entries and media) is kept. Users and keys are carried over with it, because every export from 0.4.0 on has them; the owner gets a new key from `dev` and `deploy`. Keep the export folder out of git: it holds drafts, user names and key hashes. Put it under `.femtocms/`, for example `--out .femtocms/export`.

*Production:* (if the local database is outdated too, follow only these steps: they rebuild the local site as well)

1. Export with the femtocms version that made the site: `npx femtocms@<old> --profile <name> export --out <folder>`.
2. `femtocms --profile <name> destroy` removes the production site.
3. In the project folder, `femtocms dev --reset` makes a new local database (use plain `femtocms dev` in a new folder). With `dev` running in another terminal, `femtocms --local import <folder>` loads the export into it.
4. `femtocms deploy --name <name>` creates production again and moves the local content into the new empty production.

*Local site only:* with `npx femtocms@0.5.0 dev` running in another terminal (this version's `dev` refuses the old database), export it with `femtocms --local export --out <folder>` (export only uses HTTP, so either version's export works; keep the folder out of git, for example under `.femtocms/`); stop `dev`; run `femtocms dev --reset`; then, with the new `dev` running, `femtocms --local import <folder>`.

A site made by femtocms 0.3.x first moves its content into femtocms 0.5.0 (import its 0.3.x export with 0.5.0, which accepts it), then follows the steps above with a 0.5.0 export. This femtocms refuses a 0.3.x export.

## Uninstall

```sh
npx femtocms destroy
```

`destroy` first says that it deletes the site and all its content (entries, media, users, keys) and that `femtocms export --profile <name>` keeps the content. After you type the Worker name (or pass `--confirm <worker-name>`), femtocms empties the site (everything is moved to the trash and the trash is emptied, which deletes the R2 files), then deletes the R2 bucket, the Worker and the D1 database, and removes the saved profile. This cannot be undone, and there is no automatic backup: take an `export` first if you may need the data. If the bucket still holds files that belong to no media (for example from an interrupted upload), `destroy` stops before deleting the Worker and the database, keeps the profile, and tells you how to remove those files (`cf r2 objects delete <key> --bucket-name <bucket> --force` or the dashboard) before you run it again. Only the CLI can do this: the running CMS has no permission to manage your Cloudflare account.

## Security notes

- **Keys:** the server stores only the SHA-256 hash of each key. The owner key is shown by `dev` (on every start of the local site) and by `deploy` (on every run; a newly issued key is shown only then, so save that one) and `keys create` (once); keep it secret and out of web pages. The owner's last active key cannot be revoked, and over MCP nobody can touch the owner or an admin (the people tools reach only managers, editors and contributors), so an AI connected over MCP cannot lock you out, rotate the owner's key or make an admin key. Give a key only to the user it was made for; if one leaks, revoke it with `femtocms keys revoke <id>` (find the id with `keys list`) or rotate with `keys create <user> --replace` (the owner rotates its own key with `keys create u_owner --replace`; no other admin can). An export file holds key hashes: see [Export and import](#export-and-import).
- **Public reads are public:** published entries of `public: true` collections (the default) are readable by anyone, which is what lets a landing page call the API from the browser. Put anything private in a collection with `public: false` and read it with a reader key from your server, never from the browser.
- **Drafts** are visible only to contributor, editor, manager and admin keys, or with a preview token. Preview tokens are signed, expire (24 hours by default, up to 30 days) and give read access to one entry.
- **URL import:** any contributor, editor, manager or admin key can make the Worker fetch any http(s) URL (`upload_media` with `url`, `media upload --url`). On a local `dev` site that others can reach, that includes services on your machine, so don't expose local `dev` to others.
- **Destructive operations:** emptying the trash (manager or admin) asks for no confirmation; every other delete goes to the trash and can be restored from there.
- The CLI runs `cf` and the local runner without a shell (the runner gets its settings on stdin), and the saved config is readable only by you (0600).
